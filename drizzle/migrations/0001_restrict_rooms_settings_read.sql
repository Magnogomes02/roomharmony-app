DROP POLICY IF EXISTS "settings read auth" ON public.settings;
CREATE POLICY "settings read by app users" ON public.settings FOR SELECT TO authenticated
USING (public.has_role(auth.uid(),'gestor') OR public.has_role(auth.uid(),'visualizador') OR public.has_role(auth.uid(),'profissional'));
DROP POLICY IF EXISTS "rooms read auth" ON public.rooms;
CREATE POLICY "rooms read by app users" ON public.rooms FOR SELECT TO authenticated
USING (public.has_role(auth.uid(),'gestor') OR public.has_role(auth.uid(),'visualizador') OR public.has_role(auth.uid(),'profissional'));