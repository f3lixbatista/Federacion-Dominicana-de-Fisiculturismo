-- A estos cubos sube solo el servidor (service role, que no necesita política).
-- Con las políticas para {public} cualquiera podía subir archivos con la clave pública.
DROP POLICY IF EXISTS "Subida service-role comprobantes-pago" ON storage.objects;
DROP POLICY IF EXISTS "Subida service-role comprobantes-membresia" ON storage.objects;
DROP POLICY IF EXISTS "Subida fotos-team" ON storage.objects;

-- Permitían listar los comprobantes sin sesión. Los enlaces públicos que guarda la app siguen abriendo.
DROP POLICY IF EXISTS "Lectura publica comprobantes-pago" ON storage.objects;
DROP POLICY IF EXISTS "Lectura publica comprobantes-membresia" ON storage.objects;
