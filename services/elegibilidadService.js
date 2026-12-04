// Quién puede competir en qué: sexo, edad, peso/estatura y afinidad entre categorías. Las mismas
// reglas que filtra la pantalla de inscripción (views/eventos/inscripcion.ejs).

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

function normDisciplina(s) {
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
function erroresFisicos(atleta, cat) {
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

    const disc = normDisciplina(cat.disciplina);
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

const _tope = (valor, maximo) => valor != null && valor > 0 && valor < maximo;

// Peso o estatura que la categoría exige y la ficha del atleta no tiene.
function datosFisicosFaltantes(atleta, cat) {
    const relacion = _OFFSET_UNICO[normDisciplina(cat.disciplina)] != null || !!_BANDAS_TALLA_PESO[normDisciplina(cat.disciplina)];
    const faltan = [];
    if (!atleta.estatura && (relacion || _tope(cat.estatura_min, 1000) || _tope(cat.estatura_max, 1000))) faltan.push('la estatura');
    if (!atleta.peso && (relacion || _tope(cat.peso_min, 1000) || _tope(cat.peso_max, 1000))) faltan.push('el peso');
    return faltan;
}

function calcularEdad(fechaNacimiento, hoy = new Date()) {
    const [a, m, d] = String(fechaNacimiento || '').slice(0, 10).split('-').map(Number);
    if (!a || !m || !d) return null;
    const cumplio = hoy.getMonth() + 1 > m || (hoy.getMonth() + 1 === m && hoy.getDate() >= d);
    return hoy.getFullYear() - a - (cumplio ? 0 : 1);
}

function erroresEdad(atleta, cat, hoy) {
    const modalidad = (cat.modalidad || '').toLowerCase();
    const minima = cat.edad_min > 0 ? cat.edad_min : null;
    const maxima = _tope(cat.edad_max, 200) ? cat.edad_max : null;
    const edad = calcularEdad(atleta.fecha_nacimiento, hoy);
    let piso = minima;
    let techo = maxima;
    if (modalidad === 'master') { piso = minima ?? ((cat.sexo || '').toUpperCase() === 'F' ? 35 : 40); techo = null; }
    else if (modalidad === 'junior') { piso = minima ?? 16; techo = maxima ?? 23; }
    else if (modalidad === 'children') { piso = null; techo = maxima ?? 15; }

    if (piso == null && techo == null) return [];
    if (edad == null) return ['Falta la fecha de nacimiento del atleta.'];
    if (piso != null && edad < piso) return [`Tiene ${edad} años y la categoría pide mínimo ${piso}.`];
    if (techo != null && edad > techo) return [`Tiene ${edad} años y la categoría admite hasta ${techo}.`];
    return [];
}

function erroresSexo(atleta, cat) {
    const sexo = (atleta.sexo || '').toUpperCase();
    const pide = (cat.sexo || '').toUpperCase();
    if (!['M', 'F'].includes(pide)) return [];
    if (!sexo) return ['Falta el sexo del atleta.'];
    return sexo === pide ? [] : [`Es categoría ${pide === 'F' ? 'femenina' : 'masculina'}.`];
}

const esDeParejas = (cat) => /pairs|parejas/i.test(`${cat.disciplina} ${cat.nombre}`);

const GRUPOS = {
    M: [
        ["Men's Bodybuilding", "Men's Bodybuilding Principiante", "Men's Classic Bodybuilding", "Men's Classic Bodybuilding Principiante", "Men's Classic Physique", "Men's Classic Physique Principiante", "Men's Games Classic", 'Mixed Pairs'],
        ["Men's Physique", "Men's Physique Principiante", "Men's Physique Clásico", "Men's Physique Clásico Principiante", "Men's Fit Model", "Men's Fit Model Principiante", "Men's Fitness", 'Fit Pairs', 'Fit Pairs Principiante'],
        ["Muscular Men's Physique", "Muscular Men's Physique Principiante"],
        ['Male Children Fitness']
    ],
    F: [
        ["Women's Wellness", "Women's Wellness Principiante", "Women's Fit Model", "Women's Fit Model Principiante"],
        ["Women's Bikini", "Women's Bikini Principiante", "Women's Fit Model", "Women's Fit Model Principiante", "Women's Artistic Fitness", 'Fit Pairs', 'Fit Pairs Principiante'],
        ["Women's Bodyfitness", "Women's Acrobatic Fitness"],
        ["Women's Physique", 'Mixed Pairs'],
        ['Female Children Fitness']
    ]
};

function disciplinasAfines(a, b, sexo) {
    const [x, y] = [normDisciplina(a), normDisciplina(b)];
    if (x === y) return true;
    return (GRUPOS[(sexo || '').toUpperCase()] || []).some(grupo => {
        const normas = grupo.map(normDisciplina);
        return normas.includes(x) && normas.includes(y);
    });
}

// `otras`: las categorías (filas de `categorias`) en las que el atleta ya está y seguirá estando.
function erroresAfinidad(atleta, cat, otras) {
    const modalidad = (c) => (c.modalidad || '').toLowerCase();
    const errores = [];
    otras.forEach(otra => {
        if (!disciplinasAfines(cat.disciplina, otra.disciplina, atleta.sexo)) {
            errores.push(`No es afín con "${otra.nombre}", donde ya está.`);
        } else if (normDisciplina(cat.disciplina) === normDisciplina(otra.disciplina) && modalidad(cat) === modalidad(otra)
            && (cat.division || '').toLowerCase() !== (otra.division || '').toLowerCase()) {
            errores.push(`Ya está en otra división de esa disciplina: "${otra.nombre}".`);
        }
        if (['junior', 'master'].includes(modalidad(cat)) && ['junior', 'master'].includes(modalidad(otra))) {
            errores.push(`Solo puede tener una categoría Junior o Master y ya está en "${otra.nombre}".`);
        }
        if ((modalidad(cat) === 'children') !== (modalidad(otra) === 'children')) {
            errores.push(`Las categorías infantiles no se combinan con "${otra.nombre}".`);
        }
    });
    return [...new Set(errores)];
}

function motivosNoElegible(atleta, cat, otras, hoy) {
    const faltan = datosFisicosFaltantes(atleta, cat);
    return [
        ...erroresSexo(atleta, cat),
        ...erroresEdad(atleta, cat, hoy),
        ...(faltan.length ? [`Falta ${faltan.join(' y ')} del atleta (regístralo en pesaje).`] : []),
        ...erroresFisicos(atleta, cat).map(m => m.replace(`"${cat.nombre}": `, '')),
        ...erroresAfinidad(atleta, cat, otras)
    ];
}

module.exports = { normDisciplina, erroresFisicos, calcularEdad, esDeParejas, disciplinasAfines, motivosNoElegible };
