import { createFileRoute, Outlet, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { supabase } from "@/integrations/supabase/client";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import { NotificationBell } from "@/components/NotificationBell";
import { useAuth } from "@/hooks/useAuth";
import { ConfirmDialogProvider } from "@/components/ConfirmDialog";

export const Route = createFileRoute("/_app")({
  component: AppLayout,
});

function AppLayout() {
  const { user, loading, role } = useAuth();
  const navigate = useNavigate();
  const renewalsChecked = useRef(false);

  useEffect(() => {
    if (!loading && !user) navigate({ to: "/login" });
  }, [user, loading, navigate]);

  // Rede de segurança da renovação automática: o agendador do servidor é o caminho
  // principal; quando um gestor abre o sistema, processa o que estiver pendente.
  // A função é idempotente, então rodar nas duas pontas é seguro.
  useEffect(() => {
    if (role !== "gestor" || renewalsChecked.current) return;
    renewalsChecked.current = true;
    supabase.rpc("process_contract_renewals").then(({ error }) => {
      if (error) console.warn("[renovacoes] process_contract_renewals falhou", error.message);
    });
  }, [role]);

  if (loading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <SidebarProvider>
      <div className="flex min-h-screen w-full bg-background">
        <AppSidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-10 flex h-14 items-center gap-2 border-b border-border bg-background/80 px-4 backdrop-blur">
            <SidebarTrigger className="h-11 w-11 md:h-8 md:w-8" />
            <div className="flex-1" />
            <NotificationBell />
          </header>
          <main className="min-w-0 flex-1 p-4 sm:p-6 lg:p-8">
            <ConfirmDialogProvider>
              <Outlet />
            </ConfirmDialogProvider>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
