CREATE OR REPLACE FUNCTION public._guard_profile_self_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.professional_id IS DISTINCT FROM OLD.professional_id
     AND NOT public.has_role(auth.uid(), 'gestor'::app_role)
     AND auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'Somente o gestor pode alterar o vínculo profissional';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public._guard_profile_self_update() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS trg_guard_profile_self_update ON public.profiles;
CREATE TRIGGER trg_guard_profile_self_update BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public._guard_profile_self_update();

DROP POLICY IF EXISTS "contract attachments professional read own" ON storage.objects;
CREATE POLICY "contract attachments professional read own" ON storage.objects FOR SELECT TO authenticated
USING (bucket_id = 'contract-attachments' AND public.has_role(auth.uid(), 'profissional'::app_role)
  AND EXISTS (SELECT 1 FROM public.profiles p JOIN public.professionals pr ON pr.id = p.professional_id AND pr.active
    WHERE p.id = auth.uid() AND p.professional_id::text = (storage.foldername(objects.name))[1]));

DROP POLICY IF EXISTS "contract attachments professional read receipts" ON storage.objects;
CREATE POLICY "contract attachments professional read receipts" ON storage.objects FOR SELECT TO authenticated
USING (bucket_id = 'contract-attachments' AND (storage.foldername(name))[1] = 'receipts'
  AND public.has_role(auth.uid(), 'profissional'::app_role)
  AND EXISTS (SELECT 1 FROM public.receivables r
    JOIN public.profiles p ON p.id = auth.uid()
    JOIN public.professionals pr ON pr.id = p.professional_id AND pr.active
    WHERE r.id::text = (storage.foldername(objects.name))[2] AND p.professional_id = r.professional_id));

DROP POLICY IF EXISTS "prof_files professional read own" ON storage.objects;
CREATE POLICY "prof_files professional read own" ON storage.objects FOR SELECT TO authenticated
USING (bucket_id = 'professional-attachments' AND public.has_role(auth.uid(), 'profissional'::app_role)
  AND EXISTS (SELECT 1 FROM public.profiles p JOIN public.professionals pr ON pr.id = p.professional_id AND pr.active
    WHERE p.id = auth.uid() AND p.professional_id::text = (storage.foldername(objects.name))[1]));

DELETE FROM public.user_roles ur USING auth.users u
WHERE ur.user_id = u.id AND u.email = 'visualizador@versaosaude.com';