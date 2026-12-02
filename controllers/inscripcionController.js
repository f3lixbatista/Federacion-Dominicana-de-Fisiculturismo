const { supabase, supabaseAdmin } = require('../config/supabase');
const { tienePermiso } = require('../services/permisosService');
const { agruparAbsolutos } = require('./absolutosController');

const inscripcionPage = async (req, res) => {
    try {
        let evento;
        if (req.query.evento) {
            const { data } = await supabaseAdmin
                .from('eventos').select('*').eq('id', req.query.evento).single();
            evento = data;
        } else {
            const { data } = await supabaseAdmin
                .from('eventos').select('*')
                .or('estado.eq.inscripcion,estado.eq.pesaje,estado.eq.en_progreso')
                .order('created_at', { ascending: false })
                .limit(1).single();
            evento = data;
        }

        // Paginado via .range() — PostgREST limita cada respuesta a un maximo de
        // filas (tipicamente 1000) sin importar el .limit() pedido (mismo bug ya
        // corregido en listarAtletas/listarUsuariosConRol/pesajePage, ver CLAUDE.md regla #9).
        const _PAGE_SIZE_ATLETAS = 1000;
        let arrayAtletas = [];
        let _desdeAtletas = 0;
        while (true) {
            const { data, error } = await supabaseAdmin
                .from('atletas')
                .select('id, nombre, cedula, idfdff, sexo, fecha_nacimiento, estatura, peso, gimnasio, foto_url, preparador_id, celular, email')
                .eq('estatus_afiliacion', 'habilitado')
                .order('nombre', { ascending: true })
                .range(_desdeAtletas, _desdeAtletas + _PAGE_SIZE_ATLETAS - 1);
            if (error) throw error;
            arrayAtletas = arrayAtletas.concat(data || []);
            if (!data || data.length < _PAGE_SIZE_ATLETAS) break;
            _desdeAtletas += _PAGE_SIZE_ATLETAS;
        }

        const { data: arrayPreparadores } = await supabaseAdmin
            .from('preparadores')
            .select('id, nombre_completo, gimnasio_labora')
            .order('nombre_completo', { ascending: true });

        let arrayCategorias = [];
        if (evento) {
            const { data: cats, error } = await supabaseAdmin
                .from('eventos_categorias')
                .select(`
                    id,
                    categorias!inner (id, nombre, modalidad, disciplina, sexo, division, edad_min, edad_max, parametro, peso_min, peso_max, estatura_min, estatura_max)
                `)
                .eq('evento_id', evento.id);
            arrayCategorias = cats || [];
            console.log('[inscripcionPage] eventoActual.id:', evento?.id, '| arrayCategorias.length:', arrayCategorias.length, '| error:', error?.message);
            if (error) throw error;
        }

        const estadoInscripcion = {};
        if (evento?.id) {
            const { data: filas, error: errFilas } = await supabaseAdmin
                .from('competidores').select('atleta_id, estatus_pesaje').eq('id_evento', evento.id).limit(5000);
            if (errFilas) throw errFilas;
            filas.forEach(f => {
                if (estadoInscripcion[f.atleta_id] !== 'pendiente') estadoInscripcion[f.atleta_id] = f.estatus_pesaje === 'aprobado' ? 'listo' : 'pendiente';
            });
        }

        // Calcular precios efectivos (Early Bird si aplica)
        const ahora = new Date();
        const esPrecioOferta = evento?.fecha_limite_oferta && ahora <= new Date(evento.fecha_limite_oferta);
        const precioEfectivoPrimera = esPrecioOferta
            ? (evento.costo_oferta_primera || evento.costo_primera_cat || 0)
            : (evento?.costo_primera_cat || 0);
        const precioEfectivoAdicional = esPrecioOferta
            ? (evento.costo_oferta_adicional || evento.costo_adicional || 0)
            : (evento?.costo_adicional || 0);

        // Comprobantes de pago web pendientes de validar para este evento
        let comprobantesWeb = [];
        let cuentasBancarias = [];
        if (evento?.id) {
            const [{ data: comps }, { data: cuentas }] = await Promise.all([
                supabaseAdmin.from('competidores')
                    .select('id, atleta_id, url_comprobante_pago, fecha_subida_pago, monto_total, atletas(nombre, idfdff)')
                    .eq('id_evento', evento.id)
                    .not('url_comprobante_pago', 'is', null)
                    .eq('pago_validado', false)
                    .order('fecha_subida_pago', { ascending: false }),
                supabaseAdmin.from('cuentas_bancarias')
                    .select('*')
                    .eq('activa', true)
                    .order('banco', { ascending: true })
            ]);
            // Agrupar por atleta_id (un registro por atleta)
            const vistos = new Set();
            comprobantesWeb = (comps || []).filter(c => {
                if (vistos.has(c.atleta_id)) return false;
                vistos.add(c.atleta_id);
                return true;
            });
            cuentasBancarias = cuentas || [];
        }

        res.render('eventos/inscripcion', {
            estadoInscripcion,
            eventoActual: evento || { nombre: 'Sin evento activo', estado: 'cerrado', id: null },
            arrayAtletas: arrayAtletas || [],
            arrayCategorias,
            arrayPreparadores: arrayPreparadores || [],
            precioEfectivoPrimera,
            precioEfectivoAdicional,
            esPrecioOferta: !!esPrecioOferta,
            comprobantesWeb,
            cuentasBancarias
        });
    } catch (error) {
        console.error('Error al cargar inscripción:', error.message);
        res.render('eventos/inscripcion', {
            eventoActual: { nombre: 'Error', estado: 'cerrado' },
            arrayAtletas: [],
            arrayCategorias: []
        });
    }
};

const asignarNumeros = async (req, res) => {
    const { IdCompetidor, Numero } = req.body;
    try {
        const promesas = [];
        const ids = Array.isArray(IdCompetidor) ? IdCompetidor : [IdCompetidor];
        const numeros = Array.isArray(Numero) ? Numero : [Numero];

        for (let i = 0; i < ids.length; i++) {
            if (ids[i]) {
                promesas.push(
                    supabaseAdmin
                        .from('competidores')
                        .update({ numero_atleta: numeros[i] })
                        .eq('id', ids[i])
                );
            }
        }

        await Promise.all(promesas);
        res.redirect('/inscripcion');
    } catch (error) {
        console.error('Error al asignar números:', error.message);
        res.status(500).send('Error actualizando números');
    }
};

const inscripcionAtletaPage = async (req, res) => {
    const { evento } = req.query; // Capturamos el ID del evento desde el query param
    try { // Buscamos el evento específico por su ID y que esté en estado 'inscripcion'
        const { data: eventoEspecifico, error } = await supabaseAdmin
            .from('eventos')
            .select(`
                id,
                nombre,
                lugar,
                fecha_inicio,
                costo_primera_cat,
                costo_adicional,
                fecha_limite_oferta,
                costo_oferta_primera,
                costo_oferta_adicional,
                eventos_categorias (
                    id,
                    categoria_id,
                    orden_secuencia_categoria,
                    categorias (nombre, modalidad, disciplina, division, sexo, edad_min, edad_max, parametro, peso_min, peso_max, estatura_min, estatura_max)
                )
            `)
            .eq('estado', 'inscripcion')
            .eq('id', evento) // Filtramos por el ID del evento
            .single(); // Esperamos un solo resultado

        if (error) throw error;

        if (!eventoEspecifico) {
            console.warn(`Evento ${evento} no encontrado o no está en estado 'inscripcion'.`);
            return res.render('eventos/InscripcionAtleta', {
                eventos: [], eventoId: evento, atleta: null, categoriasInscritas: [],
                estadoPago: {}, cuentasBancarias: [],
                error: "El evento especificado no existe o no está abierto para inscripción."
            });
        }

        // Verificar que la fecha del evento no haya pasado
        const _hoyInsc = new Date().toISOString().split('T')[0];
        if (eventoEspecifico.fecha_inicio && eventoEspecifico.fecha_inicio.slice(0, 10) < _hoyInsc) {
            return res.render('eventos/InscripcionAtleta', {
                eventos: [], eventoId: evento, atleta: null, categoriasInscritas: [],
                estadoPago: {}, cuentasBancarias: [],
                error: "Las inscripciones para este evento han cerrado (la fecha del evento ya pasó)."
            });
        }

        // Buscamos los datos del atleta logueado para el filtrado inteligente
        const { data: atleta } = await supabaseAdmin
            .from('atletas')
            .select('nombre, fecha_nacimiento, sexo, peso, estatura')
            .eq('id', res.locals.user.id)
            .single();

        eventoEspecifico.eventos_categorias.sort((a, b) => (a.orden_secuencia_categoria || 0) - (b.orden_secuencia_categoria || 0));
        const noElegibles = atleta
            ? eventoEspecifico.eventos_categorias.filter(r => r.categorias && _erroresFisicos(atleta, r.categorias).length).map(r => r.id)
            : [];

        // Categorías inscritas + estado del comprobante
        const { data: yaInscritas } = await supabaseAdmin
            .from('competidores')
            .select('evento_cat_id, url_comprobante_pago, pago_validado, fecha_subida_pago, monto_total')
            .eq('atleta_id', res.locals.user.id)
            .eq('id_evento', evento);

        const categoriasInscritas = (yaInscritas || []).map(c => c.evento_cat_id);

        // Estado del comprobante (tomar del primer registro que tenga URL)
        const conComprobante = (yaInscritas || []).find(c => c.url_comprobante_pago);
        const estadoPago = {
            tieneComprobante: !!conComprobante,
            pagoValidado:     conComprobante?.pago_validado || false,
            urlComprobante:   conComprobante?.url_comprobante_pago || null,
            fechaSubida:      conComprobante?.fecha_subida_pago || null
        };

        const { data: cuentasBancarias } = await supabaseAdmin
            .from('cuentas_bancarias')
            .select('*')
            .eq('activa', true)
            .order('banco', { ascending: true });

        res.render('eventos/InscripcionAtleta', {
            eventos: [eventoEspecifico],
            eventoId: evento,
            atleta: atleta || null,
            categoriasInscritas,
            noElegibles,
            montoInscrito: (yaInscritas || []).reduce((s, x) => s + Number(x.monto_total || 0), 0),
            estadoPago,
            cuentasBancarias: cuentasBancarias || []
        });
    } catch (error) {
        console.error('Error en InscripcionAtleta:', error.message);
        res.status(500).render('eventos/InscripcionAtleta', { eventos: [], eventoId: evento, atleta: null, categoriasInscritas: [], error: "Ocurrió un error interno al cargar la página de inscripción." });
    }
};

const crearCompetidor = async (req, res) => {
    try {
        const body = req.body;
        const { error } = await supabase.from('competidores').insert([{
            id_evento: body.id_evento,
            idfdff: body.idfdff,
            nombre: body.nombre,
            cedula: body.cedula,
            peso_real: body.peso_real,
            estatura_real: body.estatura_real,
            preparador: body.preparador,
            numero_competidor: 0
        }]);

        if (error) throw error;
        res.json({ estado: true, mensaje: 'Inscrito con éxito' });
    } catch (error) {
        console.error('Error creando competidor:', error.message);
        res.json({ estado: false, mensaje: 'Error al inscribir' });
    }
};

const pesajePage = async (req, res) => {
    const eventoId = req.query.evento || null;
    const user = res.locals.user;
    const puedeGuardar = user.funciones?.includes('pesaje') || tienePermiso(user.role, 'pesaje', 'editar');
    try {
        let eventoActual = null;
        let eventosAbiertos = [];
        if (eventoId) {
            const { data } = await supabaseAdmin
                .from('eventos').select('id, nombre, estado').eq('id', eventoId).single();
            eventoActual = data || null;
        } else {
            const { data, error } = await supabaseAdmin
                .from('eventos').select('id, nombre, fecha_inicio')
                .in('estado', ['inscripcion', 'pesaje'])
                .order('created_at', { ascending: false });
            if (error) throw error;
            eventosAbiertos = data || [];
            if (eventosAbiertos.length === 1) {
                return res.redirect(`/inscripcion/pesaje?evento=${eventosAbiertos[0].id}`);
            }
        }

        // Paginado via .range() — PostgREST limita cada respuesta a un maximo de
        // filas (tipicamente 1000) sin importar el .limit() pedido (mismo bug ya
        // corregido en listarAtletas/listarUsuariosConRol, ver CLAUDE.md regla #9).
        const PAGE_SIZE = 1000;
        let atletas = [];
        let desde = 0;
        while (eventoActual) {
            const { data, error } = await supabaseAdmin
                .from('atletas')
                .select('id, nombre, cedula, idfdff, estatus_afiliacion, sexo, fecha_nacimiento, peso, estatura, pesaje_evento_id, pesaje_fecha')
                .order('nombre', { ascending: true })
                .range(desde, desde + PAGE_SIZE - 1);
            if (error) throw error;
            atletas = atletas.concat(data || []);
            if (!data || data.length < PAGE_SIZE) break;
            desde += PAGE_SIZE;
        }

        res.render('eventos/pesaje', {
            atletas,
            eventoActual,
            eventosAbiertos,
            puedeGuardar,
            juezLogueado: user
        });
    } catch (error) {
        console.error('Error en pesaje:', error.message);
        res.render('eventos/pesaje', {
            atletas: [],
            eventoActual: null,
            eventosAbiertos: [],
            puedeGuardar,
            error: error.message,
            juezLogueado: user
        });
    }
};

// Guarda/corrige los datos confirmados del atleta para un evento
// especifico (Estacion de Pesaje y Medicion). Se persiste en atletas.peso/
// estatura (el valor vigente, el mismo que usa inscripcion.ejs) y se marca
// pesaje_evento_id/pesaje_fecha para saber que este atleta YA fue pesado
// para ESTE evento — asi el boton "PESAR" se puede bloquear (solo queda
// habilitado "EDITAR") y no se pueden crear pesajes duplicados por error.
// Sexo y fecha de nacimiento se piden aqui porque la mayoria de los atletas
// importados no los tiene y sin ellos no se puede inscribir.
const guardarPesajeEstacion = async (req, res) => {
    const { atletaId, eventoId, peso, estatura, sexo, fecha_nacimiento } = req.body;
    const kg = Number(peso);
    const cm = Number(estatura);
    const rechazar = (mensaje) => res.status(400).json({ estado: false, mensaje });

    if (!atletaId || !eventoId) return rechazar('Falta el atleta o el evento.');
    if (!(kg >= 15 && kg <= 250)) return rechazar('Revisa el peso: va en kilogramos (ej. 76.5).');
    if (!(cm >= 90 && cm <= 250)) return rechazar('Revisa la estatura: va en centímetros (ej. 175).');
    if (!['M', 'F'].includes(sexo)) return rechazar('Indica el sexo.');
    const hoy = new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha_nacimiento || '') || fecha_nacimiento >= hoy || fecha_nacimiento < '1920-01-01') {
        return rechazar('Revisa la fecha de nacimiento.');
    }

    try {
        const { data, error } = await supabaseAdmin
            .from('atletas')
            .update({
                peso: kg,
                estatura: cm,
                sexo,
                fecha_nacimiento,
                pesaje_evento_id: eventoId,
                pesaje_fecha: new Date().toISOString()
            })
            .eq('id', atletaId)
            .select('id');
        if (error) throw error;
        if (!data?.length) return rechazar('No se encontró el atleta.');
        res.json({ estado: true, mensaje: 'Datos confirmados.' });
    } catch (error) {
        console.error('Error guardando pesaje:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const detalleInscripcion = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: arrayCategorias } = await supabase
            .from('eventos')
            .select('*')
            .order('nombre', { ascending: true });

        const { data: atleta, error } = await supabase
            .from('atletas')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !atleta) throw error || new Error('Atleta no encontrado');

        res.render('detalleInscripcion', {
            atleta,
            arrayCategorias: arrayCategorias || [],
            error: false
        });
    } catch (error) {
        console.error('Error en detalleInscripcion:', error.message);
        res.render('detalleInscripcion', { error: true, mensaje: 'Atleta no encontrado' });
    }
};

// Disciplinas con formula propia de relacion talla-peso (peso maximo = estatura
// - offset), verificadas contra las tablas oficiales FDFF:
// - "Men's Physique Clásico": formula unica (sin clases), offset 105.
// - Las demas: el offset varia POR BANDA de estatura (Class A..I de la tabla
//   oficial), pero esas bandas NO son categorias/podios separados — son solo
//   un filtro de elegibilidad de peso. Las categorias reales a disputar son
//   unica y exclusivamente las que aparecen en los afiches (ver CLAUDE.md
//   "Elegibilidad física"): p.ej. "Fisiculturismo Clásico" (Men's Classic
//   Bodybuilding) es UNA sola categoria Open pese a que la tabla tiene 7
//   bandas; "Classic Physique" son 2 categorias (Hasta/Sobre 172cm) pese a
//   que la tabla tiene 7 bandas propias. Por eso el offset se resuelve
//   SIEMPRE por la estatura real del atleta, nunca por la categoria elegida.
// Las disciplinas con parametro 'peso'/'estatura'/'ambos' que NO estan aquí ya
// tienen su rango exacto guardado en la propia categoria (peso_min/max, estatura_min/max).
const _OFFSET_UNICO = {
    "men's physique clasico": 105,
    "men's physique clasico principiante": 105
};
const _BANDAS_TALLA_PESO = {
    "men's classic physique": [
        { max: 168, offset: 96 }, { max: 171, offset: 94 }, { max: 175, offset: 92 },
        { max: 180, offset: 89 }, { max: 188, offset: 87 }, { max: 196, offset: 85 }, { max: Infinity, offset: 83 }
    ],
    "men's classic physique principiante": [
        { max: 168, offset: 96 }, { max: 171, offset: 94 }, { max: 175, offset: 92 },
        { max: 180, offset: 89 }, { max: 188, offset: 87 }, { max: 196, offset: 85 }, { max: Infinity, offset: 83 }
    ],
    "men's classic bodybuilding": [
        { max: 168, offset: 100 }, { max: 171, offset: 98 }, { max: 175, offset: 96 },
        { max: 180, offset: 93 }, { max: 188, offset: 91 }, { max: 196, offset: 89 }, { max: Infinity, offset: 87 }
    ],
    "men's classic bodybuilding principiante": [
        { max: 168, offset: 100 }, { max: 171, offset: 98 }, { max: 175, offset: 96 },
        { max: 180, offset: 93 }, { max: 188, offset: 91 }, { max: 196, offset: 89 }, { max: Infinity, offset: 87 }
    ],
    "men's games classic": [
        { max: 162, offset: 102 }, { max: 165, offset: 101 }, { max: 168, offset: 100 }, { max: 171, offset: 99 },
        { max: 175, offset: 98 }, { max: 180, offset: 96 }, { max: 188, offset: 95 }, { max: 196, offset: 94 }, { max: Infinity, offset: 93 }
    ]
};

function _normDiscValidacion(s) {
    var chars = [0x2018, 0x2019, 0x02BC, 0x00B4, 0x0060].map(function(c){ return String.fromCharCode(c); });
    var re = new RegExp('[' + chars.join('') + ']', 'g');
    var reDiacriticos = new RegExp('[' + String.fromCharCode(0x0300) + '-' + String.fromCharCode(0x036f) + ']', 'g');
    return (s || '').toString().toLowerCase().replace(re, "'")
        .normalize('NFD').replace(reDiacriticos, '').trim();
}

function _offsetRelacion(disc, estatura) {
    if (_OFFSET_UNICO[disc] != null) return _OFFSET_UNICO[disc];
    var bandas = _BANDAS_TALLA_PESO[disc];
    if (!bandas || estatura == null) return null;
    var banda = bandas.find(function(b) { return estatura <= b.max; });
    return (banda || bandas[bandas.length - 1]).offset;
}

// Bloqueo real: el atleta debe caer estrictamente dentro del peso/estatura de la
// categoria elegida (o cumplir la formula de relacion talla-peso). Si no hay dato
// de peso/estatura del atleta o de la categoria, no se bloquea esa dimension.
async function _validarElegibilidadFisica(atleta, eventoCatIds) {
    if (!Array.isArray(eventoCatIds) || eventoCatIds.length === 0) return [];

    const { data: seleccionadas, error } = await supabaseAdmin
        .from('eventos_categorias')
        .select('id, categorias!inner(nombre, disciplina, division, parametro, peso_min, peso_max, estatura_min, estatura_max)')
        .in('id', eventoCatIds);
    if (error) throw error;

    return (seleccionadas || []).flatMap(ec => _erroresFisicos(atleta, ec.categorias || {}));
}

function _erroresFisicos(atleta, cat) {
    const errores = [];

    // Estatura: se respeta el rango de la clase (Class A/B/...) si la categoria lo define,
    // sea cual sea el parametro (aplica tambien a Men's Classic Physique).
    if (atleta.estatura) {
        if (cat.estatura_min != null && atleta.estatura < cat.estatura_min) {
            errores.push(`"${cat.nombre}": estatura ${atleta.estatura}cm está por debajo del mínimo (${cat.estatura_min}cm).`);
        }
        if (cat.estatura_max != null && cat.estatura_max < 1000 && atleta.estatura > cat.estatura_max) {
            errores.push(`"${cat.nombre}": estatura ${atleta.estatura}cm excede el máximo (${cat.estatura_max}cm).`);
        }
    }

    const disc = _normDiscValidacion(cat.disciplina);
    const offset = _offsetRelacion(disc, atleta.estatura);
    if (offset != null) {
        if (atleta.estatura && atleta.peso) {
            const pesoMax = atleta.estatura - offset;
            if (atleta.peso > pesoMax) {
                errores.push(`"${cat.nombre}": peso ${atleta.peso}kg excede el máximo permitido (${pesoMax.toFixed(1)}kg) para ${atleta.estatura}cm de estatura.`);
            }
        }
        return errores;
    }

    // Peso: se respeta el rango de la categoria si lo define.
    if (atleta.peso) {
        if (cat.peso_min != null && atleta.peso < cat.peso_min) {
            errores.push(`"${cat.nombre}": peso ${atleta.peso}kg está por debajo del mínimo (${cat.peso_min}kg).`);
        }
        if (cat.peso_max != null && cat.peso_max < 1000 && atleta.peso > cat.peso_max) {
            errores.push(`"${cat.nombre}": peso ${atleta.peso}kg excede el máximo (${cat.peso_max}kg).`);
        }
    }
    return errores;
}

// competidores.pareja_atleta_id no lleva llave foránea a atletas a propósito: una segunda
// relación haría ambiguo el `atletas(...)` que usan las demás consultas de competidores.
async function _guardarParejas(idEvento, atletaId, categorias, parejas) {
    const fijar = async (valor, filtros) => {
        let consulta = supabaseAdmin.from('competidores').update({ pareja_atleta_id: valor }).eq('id_evento', idEvento);
        for (const [columna, dato] of Object.entries(filtros)) consulta = consulta.eq(columna, dato);
        const { error } = await consulta;
        if (error) throw error;
    };

    // Quien estaba enlazado a este atleta en una categoría que dejó, queda libre.
    const { data: enlazados, error } = await supabaseAdmin.from('competidores')
        .select('id, evento_cat_id').eq('id_evento', idEvento).eq('pareja_atleta_id', atletaId);
    if (error) throw error;
    for (const fila of enlazados) {
        if (!categorias.includes(fila.evento_cat_id)) await fijar(null, { id: fila.id });
    }

    for (const [catId, parejaId] of parejas) {
        for (const id of [atletaId, parejaId].filter(Boolean)) {
            await fijar(null, { evento_cat_id: catId, pareja_atleta_id: id });
        }
        await fijar(parejaId || null, { evento_cat_id: catId, atleta_id: atletaId });
        if (parejaId) await fijar(atletaId, { evento_cat_id: catId, atleta_id: parejaId });
    }
}

const candidatosPareja = async (req, res) => {
    const { atletaId, eventoId, eventoCatId } = req.query;
    if (!atletaId || !eventoId || !eventoCatId) return res.status(400).json({ error: 'Faltan parámetros' });

    try {
        const [{ data: atleta, error: errAtleta }, { data: filas, error }] = await Promise.all([
            supabaseAdmin.from('atletas').select('sexo').eq('id', atletaId).single(),
            supabaseAdmin.from('competidores')
                .select('atleta_id, pareja_atleta_id, atletas(nombre, idfdff, sexo)')
                .eq('id_evento', eventoId).eq('evento_cat_id', eventoCatId)
        ]);
        if (errAtleta || error) throw errAtleta || error;

        const nombres = new Map(filas.map(f => [f.atleta_id, f.atletas?.nombre]));
        const sexo = (atleta.sexo || '').toUpperCase();
        res.json(filas
            .filter(f => f.atleta_id !== atletaId && f.atletas?.sexo && f.atletas.sexo.toUpperCase() !== sexo)
            .map(f => ({
                id: f.atleta_id,
                nombre: f.atletas.nombre,
                idfdff: f.atletas.idfdff,
                conOtro: f.pareja_atleta_id && f.pareja_atleta_id !== atletaId ? nombres.get(f.pareja_atleta_id) || null : null
            }))
            .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')));
    } catch (error) {
        console.error('Error buscando parejas:', error.message);
        res.status(500).json({ error: error.message });
    }
};

const guardarInscripcionAsistida = async (req, res) => {
    const { atleta_id, id_evento, categoriasElegidas, preparador_id, peso, estatura } = req.body;
    const juez_id = res.locals.user?.id;

    if (!atleta_id || !id_evento || !categoriasElegidas || categoriasElegidas.length === 0) {
        return res.status(400).json({ estado: false, mensaje: 'Datos incompletos para la inscripción.' });
    }

    try {
        // 1. Obtener datos del evento para validación de costos y fechas
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id_evento)
            .single();

        if (errEv || !evento) throw new Error('Evento no encontrado para validación de costos.');

        if (!['inscripcion', 'pesaje'].includes(evento.estado)) {
            return res.status(403).json({ estado: false, mensaje: `No se puede inscribir: el evento está en estado "${evento.estado}".` });
        }

        const ahora = new Date();
        const fechaLimite = evento.fecha_limite_oferta ? new Date(evento.fecha_limite_oferta) : null;
        const esPrecioOferta = fechaLimite && ahora <= fechaLimite;

        const categoriasArray = [...new Set(Array.isArray(categoriasElegidas) ? categoriasElegidas : [categoriasElegidas])];

        // Bloqueo real: el peso/estatura del atleta debe caer dentro de lo que exige
        // cada categoria elegida (o cumplir la formula de relacion talla-peso). Si el
        // pesaje trae peso/estatura corregidos (el staff los ajusto en el modal porque
        // el perfil estaba desactualizado), esos son los que se validan y se persisten
        // — asi el pesaje puede "editarse" en el momento en vez de solo mostrar el dato viejo.
        const { data: atletaDb } = await supabaseAdmin
            .from('atletas').select('peso, estatura').eq('id', atleta_id).single();
        const atletaFisico = {
            peso: peso != null ? peso : atletaDb?.peso,
            estatura: estatura != null ? estatura : atletaDb?.estatura
        };
        const erroresFisicos = await _validarElegibilidadFisica(atletaFisico, categoriasArray);
        if (erroresFisicos.length > 0) {
            return res.status(400).json({
                estado: false,
                mensaje: 'No se puede inscribir — el atleta no cumple los parámetros de:\n' + erroresFisicos.join('\n')
            });
        }

        const parejas = Object.entries(req.body.parejas || {}).filter(([catId]) => categoriasArray.includes(catId));
        for (const [catId, parejaId] of parejas) {
            if (!parejaId) continue;
            const { data, error } = await supabaseAdmin.from('competidores')
                .select('id').eq('id_evento', id_evento).eq('evento_cat_id', catId).eq('atleta_id', parejaId).limit(1);
            if (error) throw error;
            if (parejaId === atleta_id || !data.length) {
                return res.status(400).json({ estado: false, mensaje: 'La pareja elegida ya no está inscrita en esa categoría. Vuelve a elegirla.' });
            }
        }

        // La selección marcada REEMPLAZA a la anterior: insertar sin mirar lo que había
        // duplicaba la inscripción en cada guardado.
        const { data: previas, error: errPrev } = await supabaseAdmin
            .from('competidores')
            .select('id, evento_cat_id, uso_oferta, musica_url, foto_atletica_url, url_comprobante_pago, fecha_subida_pago, pago_validado')
            .eq('atleta_id', atleta_id)
            .eq('id_evento', id_evento);
        if (errPrev) throw errPrev;

        // Quien se preinscribió con precio de oferta lo conserva.
        const conOferta = !!esPrecioOferta || previas.some(c => c.uso_oferta);
        const p1 = conOferta ? (evento.costo_oferta_primera || evento.costo_primera_cat || 0) : (evento.costo_primera_cat || 0);
        const pA = conOferta ? (evento.costo_oferta_adicional || evento.costo_adicional || 0) : (evento.costo_adicional || 0);

        const conservadas = new Map();
        for (const fila of [...previas].sort((a, b) => Number(b.pago_validado) - Number(a.pago_validado))) {
            if (categoriasArray.includes(fila.evento_cat_id) && !conservadas.has(fila.evento_cat_id)) {
                conservadas.set(fila.evento_cat_id, fila);
            }
        }
        const idsConservados = new Set([...conservadas.values()].map(c => c.id));
        const heredado = (campo) => previas.find(c => c[campo])?.[campo] || null;

        const cobro = (index) => ({
            juez_id,
            estatus_pesaje: 'aprobado',
            monto_total: index === 0 ? p1 : pA,
            uso_oferta: conOferta
        });

        const nuevas = categoriasArray
            .map((eventoCatId, index) => ({ eventoCatId, index }))
            .filter(({ eventoCatId }) => !conservadas.has(eventoCatId))
            .map(({ eventoCatId, index }) => ({
                atleta_id,
                evento_cat_id: eventoCatId,
                id_evento,
                salida: 0,
                musica_url: heredado('musica_url'),
                foto_atletica_url: heredado('foto_atletica_url'),
                url_comprobante_pago: heredado('url_comprobante_pago'),
                fecha_subida_pago: heredado('fecha_subida_pago'),
                ...cobro(index)
            }));

        if (nuevas.length) {
            const { error } = await supabaseAdmin.from('competidores').insert(nuevas);
            if (error) throw error;
        }
        for (const [index, eventoCatId] of categoriasArray.entries()) {
            const fila = conservadas.get(eventoCatId);
            if (!fila) continue;
            const { error } = await supabaseAdmin.from('competidores').update(cobro(index)).eq('id', fila.id);
            if (error) throw error;
        }
        const sobrantes = previas.filter(c => !idsConservados.has(c.id)).map(c => c.id);
        if (sobrantes.length) {
            const { error } = await supabaseAdmin.from('competidores').delete().in('id', sobrantes);
            if (error) throw error;
        }

        await _guardarParejas(id_evento, atleta_id, categoriasArray, parejas);

        // juez_firma_id no es una columna real de `atletas` (no existe en el esquema y
        // ninguna vista/reporte la lee) — se quitó del update porque una columna
        // inválida hace fallar TODO el update, incluyendo descargo_firmado/fecha_firma_descargo
        // que sí son reales y sí se usan.
        const updateAtleta = { descargo_firmado: true, fecha_firma_descargo: new Date().toISOString() };
        if (preparador_id) updateAtleta.preparador_id = preparador_id;
        if (peso != null) updateAtleta.peso = peso;
        if (estatura != null) updateAtleta.estatura = estatura;

        const { error: errAtleta } = await supabaseAdmin
            .from('atletas')
            .update(updateAtleta)
            .eq('id', atleta_id);

        if (errAtleta) console.error('Error actualizando atleta post-inscripción:', errAtleta.message);

        res.json({ estado: true, mensaje: '¡Inscripción oficializada y categorías registradas con éxito!' });
    } catch (error) {
        console.error('🔥 Error en Inscripción Asistida:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const subirMusicaAsistida = async (req, res) => {
    const { atletaId, eventoId } = req.body;
    if (!atletaId || !eventoId) return res.status(400).json({ error: 'Faltan parámetros' });
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });

    try {
        const { data: evMusica } = await supabaseAdmin.from('eventos').select('estado').eq('id', eventoId).single();
        if (evMusica?.estado === 'cerrado') {
            return res.status(403).json({ error: 'El evento está cerrado. No se puede modificar la música.' });
        }

        const ext = (req.file.originalname.split('.').pop() || 'mp3').toLowerCase();
        const filePath = `${atletaId}/${eventoId}/musica.${ext}`;

        const { error: uploadError } = await supabaseAdmin.storage
            .from('musica_atletas')
            .upload(filePath, req.file.buffer, { contentType: req.file.mimetype, upsert: true });

        if (uploadError) throw uploadError;

        const { data: urlData } = supabaseAdmin.storage.from('musica_atletas').getPublicUrl(filePath);
        const urlMusica = `${urlData.publicUrl}?t=${Date.now()}`;

        await supabaseAdmin.from('competidores')
            .update({ musica_url: urlMusica })
            .eq('atleta_id', atletaId)
            .eq('id_evento', eventoId);

        res.json({ ok: true, url: urlMusica });
    } catch (error) {
        console.error('Error subiendo música asistida:', error.message);
        res.status(500).json({ error: error.message });
    }
};

const fichaAtleta = async (req, res) => {
    const { atletaId, eventoId } = req.query;
    if (!atletaId || !eventoId) return res.status(400).json({ error: 'Faltan parámetros' });

    try {
        const [{ data: atleta }, { data: competidores, error: errComp }] = await Promise.all([
            supabaseAdmin.from('atletas').select('preparador_id, sexo, fecha_nacimiento, estatura, peso').eq('id', atletaId).single(),
            supabaseAdmin.from('competidores').select('evento_cat_id, musica_url, pareja_atleta_id').eq('atleta_id', atletaId).eq('id_evento', eventoId)
        ]);
        if (errComp) throw errComp;

        const enlazadas = competidores.filter(c => c.pareja_atleta_id);
        let nombres = new Map();
        if (enlazadas.length) {
            const { data, error } = await supabaseAdmin
                .from('atletas').select('id, nombre').in('id', enlazadas.map(c => c.pareja_atleta_id));
            if (error) throw error;
            nombres = new Map(data.map(a => [a.id, a.nombre]));
        }

        res.json({
            parejas: Object.fromEntries(enlazadas.map(c => [c.evento_cat_id, { id: c.pareja_atleta_id, nombre: nombres.get(c.pareja_atleta_id) || '' }])),
            preparador_id: atleta?.preparador_id || null,
            sexo: atleta?.sexo || null,
            fecha_nacimiento: atleta?.fecha_nacimiento || null,
            estatura: atleta?.estatura ?? null,
            peso: atleta?.peso ?? null,
            categoriasInscritas: [...new Set((competidores || []).map(c => c.evento_cat_id).filter(Boolean))],
            musicaUrl: (competidores || []).map(c => c.musica_url).find(Boolean) || null
        });
    } catch (error) {
        console.error('Error ficha atleta:', error.message);
        res.status(500).json({ error: error.message });
    }
};

const inscribirAtleta = async (req, res) => {
    const atletaId = res.locals.user?.id;
    if (!atletaId) return res.status(401).json({ error: 'Sesión expirada' });

    const { catEventoIds, eventoId } = req.body;
    if (!Array.isArray(catEventoIds) || catEventoIds.length === 0 || !eventoId) {
        return res.status(400).json({ error: 'Datos incompletos' });
    }

    // Obtener estado + precios del evento
    const { data: evento } = await supabaseAdmin
        .from('eventos').select('costo_primera_cat, costo_adicional, costo_oferta_primera, costo_oferta_adicional, fecha_limite_oferta, estado, fecha_inicio')
        .eq('id', eventoId).single();

    // Validar que el evento siga abierto para inscripción web
    const _hoyInscWeb = new Date().toISOString().split('T')[0];
    if (!evento || evento.estado !== 'inscripcion' ||
        (evento.fecha_inicio && evento.fecha_inicio.slice(0, 10) < _hoyInscWeb)) {
        return res.status(403).json({ error: 'Las inscripciones para este evento están cerradas.' });
    }

    const ahora = new Date();
    const esPrecioOferta = evento?.fecha_limite_oferta && ahora <= new Date(evento.fecha_limite_oferta);
    const p1 = esPrecioOferta ? (evento.costo_oferta_primera || evento.costo_primera_cat || 0) : (evento.costo_primera_cat || 0);
    const pA = esPrecioOferta ? (evento.costo_oferta_adicional || evento.costo_adicional || 0) : (evento.costo_adicional || 0);

    // Bloqueo real: mismo chequeo de peso/estatura que la inscripción asistida.
    const { data: atletaFisicoWeb } = await supabaseAdmin
        .from('atletas').select('peso, estatura').eq('id', atletaId).single();
    const erroresFisicosWeb = await _validarElegibilidadFisica(atletaFisicoWeb || {}, catEventoIds);
    if (erroresFisicosWeb.length > 0) {
        return res.status(400).json({ error: 'No cumple los parámetros de: ' + erroresFisicosWeb.join(' | ') });
    }

    const { data: aprobadas, error: errAprobadas } = await supabaseAdmin
        .from('competidores').select('id')
        .eq('atleta_id', atletaId).eq('id_evento', eventoId).eq('estatus_pesaje', 'aprobado').limit(1);
    if (errAprobadas) return res.status(500).json({ error: errAprobadas.message });
    if (aprobadas.length) {
        return res.status(403).json({ error: 'Ya te inscribieron en la mesa de pesaje: los cambios se hacen allí.' });
    }

    // Reemplazar inscripciones existentes con la nueva selección
    await supabaseAdmin.from('competidores')
        .delete()
        .eq('atleta_id', atletaId)
        .eq('id_evento', eventoId);

    const inscripciones = catEventoIds.map((id, index) => ({
        atleta_id: atletaId,
        evento_cat_id: id,
        id_evento: eventoId,
        estatus_pesaje: 'pendiente',
        salida: 0,
        monto_total: index === 0 ? p1 : pA,
        uso_oferta: !!esPrecioOferta
    }));

    const { error } = await supabaseAdmin.from('competidores').insert(inscripciones);
    if (error) return res.status(500).json({ error: error.message });

    res.json({ ok: true });
};

// Sube el comprobante de pago de una inscripción web
const subirComprobanteWeb = async (req, res) => {
    const atletaId = res.locals.user?.id;
    if (!atletaId) return res.status(401).json({ ok: false, error: 'Sesión expirada' });
    if (!req.file) return res.status(400).json({ ok: false, error: 'No se recibió ningún archivo' });

    const { eventoId } = req.body;
    if (!eventoId) return res.status(400).json({ ok: false, error: 'Falta eventoId' });

    try {
        const { data: evComp } = await supabaseAdmin.from('eventos').select('estado, fecha_inicio').eq('id', eventoId).single();
        const _hoyComp = new Date().toISOString().split('T')[0];
        if (!evComp || evComp.estado === 'cerrado' || (evComp.fecha_inicio && evComp.fecha_inicio.slice(0, 10) < _hoyComp)) {
            return res.status(403).json({ ok: false, error: 'Este evento ya está cerrado.' });
        }

        const ext  = req.file.originalname.split('.').pop() || 'jpg';
        const path = `inscripcion_${atletaId}_${eventoId}_${Date.now()}.${ext}`;

        const { error: storageErr } = await supabaseAdmin.storage
            .from('comprobantes-pago')
            .upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: true });

        if (storageErr) throw storageErr;

        const { data: { publicUrl } } = supabaseAdmin.storage
            .from('comprobantes-pago').getPublicUrl(path);

        // Actualizar todos los competidores del atleta en ese evento
        const { error: dbErr } = await supabaseAdmin.from('competidores').update({
            url_comprobante_pago: publicUrl,
            fecha_subida_pago:    new Date().toISOString(),
            pago_validado:        false
        }).eq('atleta_id', atletaId).eq('id_evento', eventoId);

        if (dbErr) throw dbErr;

        // Notificar al atleta
        const { data: atleta } = await supabaseAdmin
            .from('atletas').select('nombre, email').eq('id', atletaId).single();
        const { data: evento } = await supabaseAdmin
            .from('eventos').select('nombre').eq('id', eventoId).single();
        const { notificarComprobanteRecibido } = require('../services/emailService');
        notificarComprobanteRecibido({
            email: atleta?.email,
            nombre: atleta?.nombre,
            concepto: `Inscripción — ${evento?.nombre || 'Evento'}`
        }).catch(() => {});

        res.json({ ok: true, url: publicUrl });
    } catch (err) {
        console.error('Error subiendo comprobante web:', err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
};

// ── DESCARGO IMPRIMIBLE ─────────────────────────────────────────────────────
const descargoAtleta = async (req, res) => {
    const { atletaId, eventoId } = req.query;
    if (!atletaId || !eventoId) return res.status(400).send('Faltan parámetros');

    try {
        const [{ data: atleta }, { data: evento }, { data: inscripciones }] = await Promise.all([
            supabaseAdmin.from('atletas')
                .select('nombre, cedula, pasaporte, pais, municipio, preparador, peso, estatura, email')
                .eq('id', atletaId).single(),
            supabaseAdmin.from('eventos')
                .select('id, nombre, lugar, fecha_inicio')
                .eq('id', eventoId).single(),
            // Sin numero_atleta: el dorsal se asigna en Preparación (oficializarPreparacion),
            // después de cerrar pesaje y fijar el orden de salida — no existe todavía
            // en el momento en que se imprime este descargo durante la inscripción asistida.
            supabaseAdmin.from('competidores')
                .select('monto_total, eventos_categorias(categorias(nombre))')
                .eq('atleta_id', atletaId)
                .eq('id_evento', eventoId)
        ]);

        const totalPagado = (inscripciones || []).reduce((s, c) => s + (c.monto_total || 0), 0);
        const fechaDisplay = evento?.fecha_inicio
            ? new Date(evento.fecha_inicio).toLocaleDateString('es-DO', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
            : '';

        res.render('atleta_vistas/descargo_print', {
            atleta: atleta || {},
            evento: { ...evento, fecha_display: fechaDisplay },
            inscripciones: inscripciones || [],
            totalPagado
        });
    } catch (err) {
        console.error('Error descargo:', err.message);
        res.status(500).send('Error generando descargo: ' + err.message);
    }
};

// ── LISTADO OFICIAL DE ATLETAS / POSICIONES ──────────────────────────────────
const _buildListado = async (eventoId, tipo) => {
    const [{ data: evento }, { data: comps }] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, nombre, lugar, fecha_inicio').eq('id', eventoId).single(),
        supabaseAdmin.from('competidores')
            .select(`
                evento_cat_id, numero_atleta, monto_total, posicion_final, es_ganador_absoluto,
                atletas(nombre, municipio, preparador, peso, estatura, fecha_nacimiento),
                eventos_categorias!inner(
                    id,
                    categorias(id, nombre, disciplina, modalidad, parametro)
                )
            `)
            .eq('id_evento', eventoId)
            .eq('estatus_pesaje', 'aprobado')
            .order('numero_atleta', { ascending: true })
    ]);

    // Agrupar por categoría
    const catMap = new Map();
    (comps || []).forEach(c => {
        const catId  = c.eventos_categorias?.id;
        const catNom = c.eventos_categorias?.categorias?.nombre || 'Sin categoría';
        const modalidad = c.eventos_categorias?.categorias?.modalidad || '';
        const parametro = c.eventos_categorias?.categorias?.parametro || 'ninguno';

        if (!catMap.has(catId)) {
            catMap.set(catId, { nombre: catNom, modalidad, parametro, atletas: [] });
        }

        const atl = c.atletas || {};
        const edad = atl.fecha_nacimiento
            ? Math.floor((Date.now() - new Date(atl.fecha_nacimiento)) / (365.25 * 24 * 3600 * 1000))
            : null;

        let param = '';
        if (parametro === 'peso')        param = atl.peso ? atl.peso + ' kg' : '';
        else if (parametro === 'estatura') param = atl.estatura ? atl.estatura + ' cm' : '';
        else if (parametro === 'ambos')  param = [atl.estatura ? atl.estatura + ' cm' : '', atl.peso ? atl.peso + ' kg' : ''].filter(Boolean).join('/');
        else if (parametro === 'relacion') param = [atl.estatura ? atl.estatura + ' cm' : '', atl.peso ? atl.peso + ' kg' : ''].filter(Boolean).join(' / ');
        else if (edad)                   param = edad + ' años';

        let columna_param = 'Peso/Talla/Edad (Kg/Cm/Años)';
        if (parametro === 'peso')          columna_param = 'Peso (kg)';
        else if (parametro === 'estatura') columna_param = 'Estatura (cm)';
        else if (parametro === 'ambos')    columna_param = 'Talla / Peso';
        else if (parametro === 'relacion') columna_param = 'Estatura / Peso';

        catMap.get(catId).atletas.push({
            numero:  c.numero_atleta,
            dorsal:  c.numero_atleta,
            nombre:  atl.nombre || '—',
            ciudad:  atl.municipio || '—',
            team:    atl.preparador || 'Independiente',
            param,
            posicion: c.posicion_final || null
        });
        catMap.get(catId).columna_param = columna_param;
    });

    // Con resultados, ordenar por posicion_final dentro de cada categoría
    if (tipo !== 'atletas') {
        catMap.forEach(cat => {
            cat.atletas.sort((a, b) => (a.posicion || 999) - (b.posicion || 999));
        });
    }

    const categorias = [...catMap.values()];
    const totalAtletas = categorias.reduce((s, c) => s + c.atletas.length, 0);
    const absolutos = tipo === 'completo' ? _absolutosDelListado(comps || []) : [];
    return { evento, categorias, totalAtletas, absolutos };
};

const _absolutosDelListado = (comps) => {
    const categorias = [...new Map(comps.map(c => [c.eventos_categorias.id, c.eventos_categorias])).values()];
    return agruparAbsolutos(categorias, comps).filter(g => g.disputable)
        .map(g => ({
            nombre: `Absoluto ${g.disciplina} (${g.modalidad})`,
            atletas: g.campeones
                .filter(c => c.es_ganador_absoluto)
                .map(c => ({
                    dorsal: c.numero_atleta,
                    nombre: c.atletas?.nombre || '—',
                    categoria: c.eventos_categorias.categorias.nombre,
                    team: c.atletas?.preparador || 'Independiente',
                    campeon: true
                }))
        }))
        .filter(g => g.atletas.length > 0);
};

const listadoAtletas = async (req, res) => {
    const eventoId = req.params.eventoId || req.query.eventoId;
    if (!eventoId) return res.status(400).send('Falta eventoId');
    try {
        const { evento, categorias, totalAtletas } = await _buildListado(eventoId, 'atletas');
        res.render('eventos/listado_oficial', {
            tipo: 'atletas', evento, categorias, totalAtletas, absolutos: [], puedePublicar: true
        });
    } catch (err) {
        console.error('Error listado atletas:', err.message);
        res.status(500).send('Error: ' + err.message);
    }
};

const listadoPosiciones = async (req, res) => {
    const eventoId = req.params.eventoId || req.query.eventoId;
    if (!eventoId) return res.status(400).send('Falta eventoId');
    try {
        const { evento, categorias, totalAtletas } = await _buildListado(eventoId, 'posiciones');
        res.render('eventos/listado_oficial', {
            tipo: 'posiciones', evento, categorias, totalAtletas, absolutos: [], puedePublicar: true
        });
    } catch (err) {
        console.error('Error listado posiciones:', err.message);
        res.status(500).send('Error: ' + err.message);
    }
};

const MARCA_RESULTADOS = '🏆 Resultados Oficiales';

// La publicación del Muro es la que marca que los resultados ya son visibles para todos.
const resultadosPublicados = async (eventoId) => {
    const { data, error } = await supabaseAdmin.from('publicaciones_muro')
        .select('id')
        .eq('evento_id', eventoId)
        .like('descripcion', `${MARCA_RESULTADOS}%`)
        .limit(1);
    if (error) throw error;
    return data.length > 0;
};

// Un solo documento con las posiciones por categoría y los campeones absolutos.
const resultadosCompletos = async (req, res) => {
    try {
        const publicado = await resultadosPublicados(req.params.id);
        const rol = res.locals.user?.role;
        if (!publicado && !['admin', 'estadistico', 'ejecutivo'].includes(rol)) {
            return res.status(404).send('Los resultados de este evento todavía no están publicados.');
        }
        const { evento, categorias, totalAtletas, absolutos } = await _buildListado(req.params.id, 'completo');
        res.render('eventos/listado_oficial', {
            tipo: 'completo', evento, categorias, totalAtletas, absolutos,
            puedePublicar: !publicado && !!rol && tienePermiso(rol, 'noticias', 'crear')
        });
    } catch (err) {
        console.error('Error resultados completos:', err.message);
        res.status(500).send('No se pudieron cargar los resultados.');
    }
};

// Noticia en texto plano (la vista no interpreta HTML) y publicación en el Muro.
const _publicarResultados = async (eventoId, autorId) => {
    if (await resultadosPublicados(eventoId)) return 'Estos resultados ya están publicados.';
    const [{ absolutos }, { data: evento, error }] = await Promise.all([
        _buildListado(eventoId, 'completo'),
        supabaseAdmin.from('eventos').select('nombre, url_afiche_evento').eq('id', eventoId).single()
    ]);
    if (error) throw error;

    const campeones = absolutos.flatMap(g => g.atletas
        .filter(a => a.campeon)
        .map(a => `• ${g.nombre.replace('Absoluto ', '')}: ${a.nombre} (#${a.dorsal})`));
    const contenido = [
        `Ya están disponibles los resultados oficiales de ${evento.nombre}.`,
        ...(campeones.length ? ['', 'CAMPEONES ABSOLUTOS', ...campeones] : []),
        '', `Listado completo: https://fdffrd.com/eventos/${eventoId}/resultados`
    ].join('\n');

    const noticia = await supabaseAdmin.from('noticias').insert({
        titulo: `Resultados Oficiales — ${evento.nombre}`,
        contenido,
        imagen_url: evento.url_afiche_evento || null,
        es_destacada: true,
        autor_id: autorId
    });
    if (noticia.error) throw noticia.error;

    const muro = await supabaseAdmin.from('publicaciones_muro').insert({
        evento_id: eventoId,
        descripcion: `${MARCA_RESULTADOS}: ${evento.nombre}. Posiciones de todas las categorías y campeones absolutos.`,
        foto_url: evento.url_afiche_evento || '/img/fdff3.jpg',
        tipo_contenido: 'noticia',
        fecha_publicacion: new Date().toISOString()
    });
    if (muro.error) throw muro.error;
    return null;
};

const publicarListado = async (req, res) => {
    const { evento_id, tipo } = req.body;
    if (!evento_id || !tipo) return res.status(400).json({ ok: false, error: 'Faltan parámetros' });

    try {
        if (tipo === 'completo') {
            const problema = await _publicarResultados(evento_id, res.locals.user.id);
            return problema ? res.status(409).json({ ok: false, error: problema }) : res.json({ ok: true });
        }

        const { evento, categorias, totalAtletas } = await _buildListado(evento_id, tipo);

        const esPos = tipo === 'posiciones';
        const titulo = esPos
            ? `Resultado Oficial por Categorías — ${evento.nombre}`
            : `Atletas Inscritos por Categorías en el ${evento.nombre}`;

        // Construir HTML para el contenido de la noticia
        let html = `<p><strong>Total de participantes: ${totalAtletas}</strong></p>`;
        categorias.forEach((cat, idx) => {
            html += `<h5 style="margin-top:12px;background:#c00;color:#fff;padding:4px 8px;">${idx + 1}. ${cat.nombre}</h5>`;
            html += `<table style="width:100%;border-collapse:collapse;font-size:0.9rem;">`;
            html += `<thead><tr style="background:#333;color:#fff;"><th style="padding:4px 8px;text-align:left;">No.</th><th style="padding:4px 8px;">Nombre y Apellido</th><th style="padding:4px 8px;">Ciudad</th><th style="padding:4px 8px;">Team</th><th style="padding:4px 8px;">${esPos ? 'Posición' : cat.columna_param}</th></tr></thead><tbody>`;
            cat.atletas.forEach((a, i) => {
                const bg = i % 2 === 0 ? '#fff' : '#f7f7f7';
                const val = esPos ? (a.posicion ? a.posicion + '°' : '—') : (a.param || '—');
                html += `<tr style="background:${bg};"><td style="padding:3px 8px;text-align:center;font-weight:bold;">${a.dorsal || (i + 1)}</td><td style="padding:3px 8px;font-weight:bold;">${a.nombre}</td><td style="padding:3px 8px;">${a.ciudad}</td><td style="padding:3px 8px;">${a.team}</td><td style="padding:3px 8px;text-align:center;font-weight:bold;">${val}</td></tr>`;
            });
            html += `</tbody></table><p style="text-align:right;font-size:0.8rem;color:#777;">Σ = ${cat.atletas.length}</p>`;
        });

        // Insertar en tabla noticias
        const { error } = await supabaseAdmin.from('noticias').insert({
            titulo,
            contenido:    html,
            es_destacada: esPos,
            autor_id:     req.user?.id || null,
            evento_ref_id: evento_id   // columna opcional para vincular al evento
        });

        if (error && error.message.includes('evento_ref_id')) {
            // Si la columna no existe, publicar sin ella
            await supabaseAdmin.from('noticias').insert({
                titulo,
                contenido:    html,
                es_destacada: esPos,
                autor_id:     req.user?.id || null
            });
        } else if (error) {
            throw error;
        }

        res.json({ ok: true });
    } catch (err) {
        console.error('Error publicarListado:', err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
};

const cerrarInscripcionesWeb = async (req, res) => {
    const { eventoId } = req.body;
    if (!eventoId) return res.status(400).json({ ok: false, mensaje: 'Falta eventoId' });

    const { error } = await supabaseAdmin
        .from('eventos')
        .update({ estado: 'pesaje' })
        .eq('id', eventoId);

    if (error) return res.status(500).json({ ok: false, mensaje: error.message });
    res.json({ ok: true });
};

module.exports = {
    inscripcionPage,
    asignarNumeros,
    inscripcionAtletaPage,
    crearCompetidor,
    pesajePage,
    guardarPesajeEstacion,
    detalleInscripcion,
    guardarInscripcionAsistida,
    inscribirAtleta,
    subirComprobanteWeb,
    fichaAtleta,
    candidatosPareja,
    subirMusicaAsistida,
    cerrarInscripcionesWeb,
    descargoAtleta,
    listadoAtletas,
    listadoPosiciones,
    resultadosCompletos,
    resultadosPublicados,
    publicarListado
};
