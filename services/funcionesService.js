const { supabaseAdmin } = require('../config/supabase');

// Marcas del personal de un evento; una persona puede tener varias. Viven en app_metadata de la
// cuenta (solo la escribe la service role): `staff` y `rol_permisos` siguen siendo escribibles con
// la llave anon pública y no sirven para decidir permisos.
const FUNCIONES = ['juez', 'pesaje', 'estadistico'];

function funcionesDe(authUser, rol) {
    const marcadas = authUser?.app_metadata?.funciones;
    if (Array.isArray(marcadas)) return marcadas.filter(f => FUNCIONES.includes(f));
    return rol === 'juez' || rol === 'estadistico' ? [rol] : [];
}

// profiles.role admite un solo valor: manda la función con más acceso. "pesaje" no es un rol.
function rolPrincipal(rolActual, funciones, esAtleta) {
    if (rolActual === 'admin' || rolActual === 'ejecutivo') return rolActual;
    if (funciones.includes('estadistico')) return 'estadistico';
    if (funciones.includes('juez')) return 'juez';
    if (rolActual === 'juez' || rolActual === 'estadistico') return esAtleta ? 'atleta' : 'general';
    return rolActual;
}

async function listarEquipo() {
    const [porRol, porMarca] = await Promise.all([
        supabaseAdmin.from('profiles').select('id').in('role', ['juez', 'estadistico']),
        supabaseAdmin.from('staff').select('id').not('area_asignada', 'is', null)
    ]);
    if (porRol.error) throw porRol.error;
    if (porMarca.error) throw porMarca.error;

    const ids = [...new Set([...porRol.data, ...porMarca.data].map(f => f.id))];
    if (!ids.length) return [];

    const { data: perfiles, error } = await supabaseAdmin
        .from('profiles').select('id, nombre, email, role').in('id', ids);
    if (error) throw error;

    const equipo = await Promise.all(perfiles.map(async (p) => {
        const { data } = await supabaseAdmin.auth.admin.getUserById(p.id);
        return {
            id: p.id,
            nombre: p.nombre || '(sin nombre)',
            email: data?.user?.email || p.email,
            role: p.role,
            funciones: funcionesDe(data?.user, p.role),
            ultimoIngreso: data?.user?.last_sign_in_at || null
        };
    }));
    return equipo.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

async function listarJuecesDePanel() {
    const equipo = await listarEquipo();
    return equipo.filter(p => p.funciones.includes('juez')).map(p => ({ id: p.id, nombre: p.nombre }));
}

async function guardarFunciones(userId, solicitadas) {
    const funciones = FUNCIONES.filter(f => (solicitadas || []).includes(f));

    const { data: perfil, error: errPerfil } = await supabaseAdmin
        .from('profiles').select('id, nombre, role').eq('id', userId).single();
    if (errPerfil || !perfil) throw new Error('No se encontró la cuenta.');

    const { data: atleta } = await supabaseAdmin.from('atletas').select('id').eq('id', userId).maybeSingle();

    const { error: errAuth } = await supabaseAdmin.auth.admin.updateUserById(userId, { app_metadata: { funciones } });
    if (errAuth) throw errAuth;

    const role = rolPrincipal(perfil.role, funciones, !!atleta);
    if (role !== perfil.role) {
        const { error } = await supabaseAdmin.from('profiles').update({ role }).eq('id', userId);
        if (error) throw error;
    }

    const { error: errStaff } = await supabaseAdmin.from('staff').upsert({
        id: userId,
        nombre_completo: perfil.nombre || '(sin nombre)',
        area_asignada: funciones.join(',') || null
    });
    if (errStaff) throw errStaff;

    return { funciones, role };
}

async function quitarFunciones(userId) {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, { app_metadata: { funciones: null } });
    if (error) throw error;
    await supabaseAdmin.from('staff').update({ area_asignada: null }).eq('id', userId);
}

async function crearCuentaEquipo({ nombre, email, password, funciones }) {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    const id = data.user.id;
    const { error: errPerfil } = await supabaseAdmin
        .from('profiles').upsert({ id, nombre, email, role: 'general' }, { onConflict: 'id' });
    if (errPerfil) throw errPerfil;
    await guardarFunciones(id, funciones);
    return id;
}

const _normalizar = (t) => String(t || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

async function buscarCuentas(texto) {
    const palabras = _normalizar(texto).split(/\s+/).filter(Boolean);
    if (palabras.join('').length < 3) return [];

    const encontradas = [];
    let desde = 0;
    while (encontradas.length < 20) {
        const { data, error } = await supabaseAdmin
            .from('profiles').select('id, nombre, email, role').order('nombre').range(desde, desde + 999);
        if (error) throw error;
        for (const p of data) {
            const donde = _normalizar(`${p.nombre} ${p.email}`);
            if (palabras.every(w => donde.includes(w))) encontradas.push(p);
        }
        if (data.length < 1000) break;
        desde += 1000;
    }
    return encontradas.slice(0, 20);
}

module.exports = {
    FUNCIONES, funcionesDe, rolPrincipal, listarEquipo, listarJuecesDePanel,
    guardarFunciones, quitarFunciones, crearCuentaEquipo, buscarCuentas
};
