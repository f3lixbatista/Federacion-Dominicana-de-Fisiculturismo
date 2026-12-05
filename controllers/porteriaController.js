// Portería: quién puede pasar. Atletas inscritos en el evento, jueces, staff activo y personal técnico.
// No guarda nada, así que puede haber tantas puertas como dispositivos.
const { supabaseAdmin } = require('../config/supabase');
const { funcionesDe } = require('../services/funcionesService');
const { leerTodo } = require('../services/consultasService');
const { normalizarBusqueda } = require('../services/textoService');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FUNCION = { juez: 'Juez', pesaje: 'Personal técnico · Pesaje', estadistico: 'Personal técnico · Estadística' };
const DIRECCION = ['admin', 'ejecutivo'];
// La preselección web sola no es inscripción: hace falta el pago validado o haber pasado por la mesa.
const estaInscrito = (fila) => fila.estatus_pesaje === 'aprobado' || !!fila.pago_validado;

const verPorteria = async (req, res) => {
    try {
        const { data: evento, error } = await supabaseAdmin.from('eventos').select('id, nombre').eq('id', req.params.id).single();
        if (error) throw error;
        res.render('eventos/scanner', { evento });
    } catch (error) {
        console.error('Error en Portería:', error.message);
        res.status(404).send('No se pudo abrir la portería de este evento.');
    }
};

const buscarPersonas = async (req, res) => {
    const palabras = normalizarBusqueda(req.query.q).split(' ').filter(Boolean);
    if (palabras.join('').length < 3) return res.json({ personas: [] });
    try {
        const [atletas, equipo, staff, inscritos, sillas] = await Promise.all([
            leerTodo(() => supabaseAdmin.from('atletas').select('id, nombre, cedula, idfdff')),
            leerTodo(() => supabaseAdmin.from('profiles').select('id, nombre').in('role', [...DIRECCION, 'juez', 'estadistico'])),
            leerTodo(() => supabaseAdmin.from('staff').select('id, nombre_completo').eq('activo', true)),
            leerTodo(() => supabaseAdmin.from('competidores').select('id, atleta_id, estatus_pesaje, pago_validado').eq('id_evento', req.params.id)),
            supabaseAdmin.from('panel_sillas_jueces').select('juez_id, profiles(nombre), paneles_jueces!inner(id_evento)').eq('paneles_jueces.id_evento', req.params.id)
        ]);
        if (sillas.error) throw sillas.error;

        const personas = new Map();
        const sumar = (id, nombre, datos) => personas.set(id, { id, nombre, cedula: '', idfdff: '', delEquipo: false, ...personas.get(id), ...datos });
        atletas.forEach(a => sumar(a.id, a.nombre, { cedula: a.cedula || '', idfdff: a.idfdff || '' }));
        equipo.forEach(p => sumar(p.id, p.nombre, { delEquipo: true }));
        staff.forEach(s => sumar(s.id, s.nombre_completo, { delEquipo: true }));
        sillas.data.forEach(s => sumar(s.juez_id, s.profiles?.nombre, { delEquipo: true }));
        const inscrito = new Set(inscritos.filter(estaInscrito).map(c => c.atleta_id));
        const peso = (p) => inscrito.has(p.id) || p.delEquipo ? 0 : 1;

        res.json({
            personas: [...personas.values()]
                .filter(p => { const texto = normalizarBusqueda(`${p.nombre} ${p.cedula} ${p.idfdff}`); return palabras.every(w => texto.includes(w)); })
                .sort((a, b) => peso(a) - peso(b) || String(a.nombre).localeCompare(String(b.nombre), 'es'))
                .slice(0, 15)
                .map(p => ({ id: p.id, nombre: p.nombre, detalle: [p.idfdff, p.cedula].filter(Boolean).join(' · '), inscrito: inscrito.has(p.id), equipo: p.delEquipo }))
        });
    } catch (error) {
        console.error('Error buscando en Portería:', error.message);
        res.status(500).json({ personas: [] });
    }
};

const validarAcceso = async (req, res) => {
    const { id: idEvento, idPersona } = req.params;
    if (!UUID.test(idPersona)) return res.status(404).json({ ok: false, mensaje: 'Código no reconocido.' });
    try {
        const [atleta, inscripciones, perfil, staff, sillas, cuenta] = await Promise.all([
            supabaseAdmin.from('atletas').select('nombre, foto_url, cedula').eq('id', idPersona).maybeSingle(),
            supabaseAdmin.from('competidores')
                .select('numero_atleta, estatus_pesaje, pago_validado, eventos_categorias ( categorias ( nombre ) )')
                .eq('atleta_id', idPersona).eq('id_evento', idEvento).order('numero_atleta', { ascending: true }),
            supabaseAdmin.from('profiles').select('nombre, role').eq('id', idPersona).maybeSingle(),
            supabaseAdmin.from('staff').select('nombre_completo, puesto_especifico, activo').eq('id', idPersona).maybeSingle(),
            supabaseAdmin.from('panel_sillas_jueces')
                .select('numero_silla, es_presidente, paneles_jueces!inner(numero_panel, id_evento)')
                .eq('juez_id', idPersona).eq('paneles_jueces.id_evento', idEvento),
            supabaseAdmin.auth.admin.getUserById(idPersona)
        ]);
        const error = atleta.error || inscripciones.error || perfil.error || staff.error || sillas.error;
        if (error) throw error;

        const nombre = atleta.data?.nombre || perfil.data?.nombre || staff.data?.nombre_completo;
        if (!nombre) return res.status(404).json({ ok: false, mensaje: 'Persona no encontrada en el sistema.' });

        const validas = inscripciones.data.filter(estaInscrito);
        const inscrito = validas.length > 0;
        const funciones = funcionesDe(cuenta.data?.user, perfil.data?.role);
        const motivos = [
            ...(inscrito ? ['Atleta inscrito'] : []),
            ...sillas.data.map(s => `${s.es_presidente ? 'Presidente de Mesa' : 'Juez'} · Panel ${s.paneles_jueces.numero_panel}, silla ${s.numero_silla}`),
            ...funciones.filter(f => f !== 'juez' || !sillas.data.length).map(f => FUNCION[f]),
            ...(DIRECCION.includes(perfil.data?.role) ? ['Dirección FDFF'] : []),
            ...(staff.data?.activo ? [`Staff${staff.data.puesto_especifico ? ' · ' + staff.data.puesto_especifico : ''}`] : [])
        ];
        const acceso = motivos.length > 0;

        // Estar inscrito implica haber pagado. El pesaje pendiente se avisa, pero no cierra la puerta.
        const avisos = validas.some(c => c.estatus_pesaje !== 'aprobado') ? ['Pesaje pendiente'] : [];

        let rechazo = 'No figura como juez, staff ni personal técnico: debe pagar boleta de entrada.';
        if (inscripciones.data.length) rechazo = 'Solo preseleccionó categorías por la web: no está inscrito. Debe completar la inscripción o pagar boleta de entrada.';
        else if (atleta.data) rechazo = 'Atleta NO inscrito en este evento: debe pagar boleta de entrada.';

        res.json({
            ok: true,
            acceso,
            mensaje: acceso ? motivos.join(' · ') : rechazo,
            avisos,
            persona: { nombre, foto_url: atleta.data?.foto_url || null, cedula: atleta.data?.cedula || null },
            participaciones: validas.map(c => ({ dorsal: c.numero_atleta, categoria: c.eventos_categorias?.categorias?.nombre || '—' }))
        });
    } catch (error) {
        console.error('Error validando acceso:', error.message);
        res.status(500).json({ ok: false, mensaje: 'No se pudo verificar. Intenta de nuevo.' });
    }
};

module.exports = { verPorteria, buscarPersonas, validarAcceso };
