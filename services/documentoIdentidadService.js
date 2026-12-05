// Fotos de cédula o pasaporte: bucket privado, una carpeta por atleta. No se guarda nada en `atletas`
// porque esa tabla todavía se puede leer con la llave pública.
const { supabaseAdmin } = require('../config/supabase');

const BUCKET = 'documentos-identidad';
const LIMITE_BYTES = 5 * 1024 * 1024;
const LADOS = { cedula: ['frente', 'dorso'], pasaporte: ['frente'] };
const ARCHIVO = /^(cedula|pasaporte)_(frente|dorso)_(\d+)\.(jpg|png|webp)$/;

// El tipo se decide por los primeros bytes: el nombre y el mimetype los pone quien sube.
const FORMATOS = [
    { ext: 'jpg', mime: 'image/jpeg', es: (b) => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
    { ext: 'png', mime: 'image/png', es: (b) => b.subarray(1, 4).toString('latin1') === 'PNG' && b[0] === 0x89 },
    { ext: 'webp', mime: 'image/webp', es: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' }
];

class DocumentoInvalido extends Error {}

const almacen = () => supabaseAdmin.storage.from(BUCKET);
let bucketListo = false;

async function asegurarBucket() {
    if (bucketListo) return;
    const { error } = await supabaseAdmin.storage.createBucket(BUCKET, {
        public: false, fileSizeLimit: LIMITE_BYTES, allowedMimeTypes: FORMATOS.map(f => f.mime)
    });
    if (error) {
        const { data, error: errBucket } = await supabaseAdmin.storage.getBucket(BUCKET);
        if (errBucket) throw error;
        if (data.public) throw new Error(`El bucket ${BUCKET} es público: no se guardan documentos ahí.`);
    }
    bucketListo = true;
}

// Solo la última subida: si una limpieza anterior falló, los restos no se mezclan.
async function listar(idAtleta) {
    const { data, error } = await almacen().list(idAtleta, { limit: 50 });
    if (error) {
        if (/not found/i.test(error.message)) return [];
        throw error;
    }
    return (data || []).flatMap(f => {
        const partes = ARCHIVO.exec(f.name);
        return partes ? [{ tipo: partes[1], lado: partes[2], marca: Number(partes[3]), ruta: `${idAtleta}/${f.name}` }] : [];
    });
}

async function quitar(rutas) {
    if (!rutas.length) return;
    const { error } = await almacen().remove(rutas);
    if (error) throw error;
}

async function guardar(idAtleta, tipo, archivos) {
    if (!Object.hasOwn(LADOS, tipo)) throw new DocumentoInvalido('Elige cédula o pasaporte.');
    const fotos = LADOS[tipo].map(lado => {
        const buffer = archivos?.[lado]?.[0]?.buffer;
        if (!buffer) throw new DocumentoInvalido(tipo === 'cedula' ? 'La cédula lleva las dos fotos: delantera y trasera.' : 'Falta la foto del pasaporte.');
        const formato = FORMATOS.find(f => f.es(buffer));
        if (!formato) throw new DocumentoInvalido('La foto debe ser JPG, PNG o WEBP.');
        return { lado, buffer, formato };
    });

    await asegurarBucket();
    const anteriores = await listar(idAtleta);
    const marca = Date.now();
    const subidas = [];
    try {
        for (const { lado, buffer, formato } of fotos) {
            const ruta = `${idAtleta}/${tipo}_${lado}_${marca}.${formato.ext}`;
            const { error } = await almacen().upload(ruta, buffer, { contentType: formato.mime });
            if (error) throw error;
            subidas.push(ruta);
        }
    } catch (error) {
        await quitar(subidas).catch(() => {});
        throw error;
    }
    await quitar(anteriores.map(a => a.ruta));
}

// Enlaces firmados que caducan; el documento nunca tiene una dirección permanente.
async function conEnlaces(idAtleta, segundos = 600) {
    const archivos = await listar(idAtleta);
    if (!archivos.length) return null;
    const marca = Math.max(...archivos.map(a => a.marca));
    const vigentes = archivos.filter(a => a.marca === marca).sort((a, b) => b.lado.localeCompare(a.lado));
    const { data, error } = await almacen().createSignedUrls(vigentes.map(a => a.ruta), segundos);
    if (error) throw error;
    return {
        tipo: vigentes[0].tipo,
        fecha: new Date(marca),
        fotos: vigentes.map((a, i) => ({ lado: a.lado, url: data[i]?.signedUrl }))
    };
}

const borrar = async (idAtleta) => quitar((await listar(idAtleta)).map(a => a.ruta));

module.exports = { guardar, conEnlaces, borrar, DocumentoInvalido, LIMITE_BYTES };
