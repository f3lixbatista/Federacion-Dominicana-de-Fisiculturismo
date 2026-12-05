// Fotos de cédula (delantera y trasera) o pasaporte. Acompaña a views/template/documentoIdentidad.ejs.
// Las fotos se reducen en el navegador antes de subirlas: las de un celular pasan fácil de 5 MB.

async function reducir(archivo, maximo = 1600) {
  const url = URL.createObjectURL(archivo);
  try {
    const imagen = new Image();
    imagen.src = url;
    await imagen.decode();
    const escala = Math.min(1, maximo / Math.max(imagen.naturalWidth, imagen.naturalHeight));
    const lienzo = document.createElement('canvas');
    lienzo.width = Math.round(imagen.naturalWidth * escala);
    lienzo.height = Math.round(imagen.naturalHeight * escala);
    lienzo.getContext('2d').drawImage(imagen, 0, 0, lienzo.width, lienzo.height);
    return await new Promise((bien, mal) => lienzo.toBlob((b) => (b ? bien(b) : mal(new Error('sin imagen'))), 'image/jpeg', 0.85));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function iniciarDocumentoIdentidad(selector = '#documentoIdentidad') {
  const raiz = document.querySelector(selector);
  if (!raiz) return null;
  const tipo = raiz.querySelector('[data-doc-tipo]');
  const cajas = new Map([...raiz.querySelectorAll('[data-doc-lado]')].map((c) => [c.dataset.docLado, c]));
  const error = raiz.querySelector('[data-doc-error]');
  const fotos = new Map();

  const avisar = (mensaje) => {
    error.textContent = mensaje || '';
    error.style.display = mensaje ? 'block' : 'none';
  };
  const lados = () => (tipo.value === 'pasaporte' ? ['frente'] : ['frente', 'dorso']);
  const pintarTipo = () => {
    cajas.get('dorso').style.display = tipo.value === 'pasaporte' ? 'none' : '';
    cajas.get('frente').querySelector('[data-doc-titulo]').textContent = tipo.value === 'pasaporte' ? 'Página de la foto' : 'Foto delantera';
  };

  async function poner(lado, archivo) {
    const caja = cajas.get(lado);
    if (!caja || !archivo) return;
    try {
      const foto = await reducir(archivo);
      fotos.set(lado, foto);
      const vista = caja.querySelector('img');
      URL.revokeObjectURL(vista.src);
      vista.src = URL.createObjectURL(foto);
      vista.style.display = 'block';
      caja.querySelector('[data-doc-vacio]').style.display = 'none';
      avisar('');
    } catch {
      avisar('No se pudo abrir esa imagen. Prueba con una foto JPG o PNG.');
    }
  }

  tipo.addEventListener('change', () => { avisar(''); pintarTipo(); });
  cajas.forEach((caja, lado) => caja.querySelector('input').addEventListener('change', (e) => poner(lado, e.target.files[0])));
  pintarTipo();

  const faltante = () => {
    if (lados().every((l) => fotos.has(l))) return '';
    return tipo.value === 'pasaporte' ? 'Falta la foto del pasaporte.' : 'La cédula lleva las dos fotos: delantera y trasera.';
  };

  return {
    poner,
    avisar,
    faltante,
    hayFotos: () => lados().some((l) => fotos.has(l)),
    fijarTipo(valor) { tipo.value = valor; pintarTipo(); },
    async enviar() {
      const pendiente = faltante();
      if (pendiente) throw new Error(pendiente);
      const datos = new FormData();
      datos.append('tipo', tipo.value);
      lados().forEach((l) => datos.append(l, fotos.get(l), `${l}.jpg`));
      const respuesta = await fetch('/atletas/perfil/documento-identidad', { method: 'POST', body: datos });
      const cuerpo = await respuesta.json().catch(() => null);
      if (!cuerpo) throw new Error('Tu sesión expiró. Inicia sesión de nuevo.');
      if (!cuerpo.estado) throw new Error(cuerpo.mensaje);
      return cuerpo;
    },
  };
}
