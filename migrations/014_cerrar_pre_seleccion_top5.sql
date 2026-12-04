-- El Top 5 solo lo ven estadística y el presidente de mesa: la app lo lee y escribe con service_role.
-- Ejecutar DESPUÉS de publicar la versión que ya no lo lee desde el navegador.
ALTER TABLE public.pre_seleccion_top5 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pre_seleccion_top5 FROM anon, authenticated;
NOTIFY pgrst, 'reload schema';
