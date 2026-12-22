import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Copy, ExternalLink, MessageCircle, PenLine } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Json, Tables } from "@/integrations/supabase/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useConfirm } from "@/components/ConfirmDialog";
import { formatAnyDateBR } from "@/lib/dateOnly";
import type { SignatureSnapshot } from "@/lib/contractPdf";

type SignatureRequest = Tables<"signature_requests">;

export interface SignatureTarget {
  contractId: string;
  addendumId: string | null;
  /** "o contrato" ou "o 2º aditivo": usado nos textos. */
  label: string;
  professionalName: string;
  professionalPhone: string | null;
}

interface Props {
  target: SignatureTarget | null;
  /** Monta o documento exatamente como será assinado (modelo + dados). */
  buildSnapshot: () => Promise<SignatureSnapshot>;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
  /** Opções do documento, mostradas antes de gerar o link. */
  options?: ReactNode;
  /** Impede gerar o link enquanto as opções não estiverem válidas. */
  optionsInvalid?: boolean;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

/** Telefone para o link do WhatsApp (adiciona 55 quando vier só com DDD). */
function whatsappNumber(phone: string | null): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  if (d.length === 10 || d.length === 11) return `55${d}`;
  if (d.length === 12 || d.length === 13) return d;
  return null;
}

const STATUS_LABEL: Record<string, string> = {
  pendente: "Aguardando assinatura",
  assinado: "Assinado",
  cancelado: "Cancelado",
};

export function SignatureRequestDialog({ target, buildSnapshot, onOpenChange, onChanged, options, optionsInvalid }: Props) {
  const { confirm } = useConfirm();
  const [requests, setRequests] = useState<SignatureRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [days, setDays] = useState("7");
  const [creating, setCreating] = useState(false);
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);

  const open = !!target;
  const isLocal = typeof window !== "undefined" && /^(localhost|127\.|\[::1\])/.test(window.location.hostname);

  const load = useCallback(async () => {
    if (!target) return;
    setLoading(true);
    let q = supabase
      .from("signature_requests")
      .select("*")
      .eq("contract_id", target.contractId)
      .order("created_at", { ascending: false });
    q = target.addendumId ? q.eq("addendum_id", target.addendumId) : q.eq("document_type", "contrato");
    const { data, error } = await q;
    if (error) toast.error("Erro ao carregar os pedidos de assinatura", { description: error.message });
    setRequests((data as SignatureRequest[]) ?? []);
    setLoading(false);
  }, [target]);

  useEffect(() => {
    setLink(null);
    setDays("7");
    if (target) void load();
    // recarrega só quando o documento muda
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.contractId, target?.addendumId]);

  const pending = requests.find((r) => r.status === "pendente" && new Date(r.expires_at) > new Date()) ?? null;
  const signed = requests.find((r) => r.status === "assinado") ?? null;

  async function create() {
    if (!target) return;
    if (pending) {
      const ok = await confirm({
        title: "Gerar um novo link?",
        description: "O link anterior deixa de funcionar. Por segurança, o endereço de um link já criado não pode ser mostrado de novo.",
        confirmLabel: "Gerar novo link",
        cancelLabel: "Voltar",
      });
      if (!ok) return;
    }
    setCreating(true);
    try {
      const snapshot = await buildSnapshot();
      const { data, error } = await supabase.rpc("create_signature_request", {
        _contract_id: target.contractId,
        // null = pedido do contrato (a função aceita NULL; o tipo gerado exige string)
        _addendum_id: target.addendumId as unknown as string,
        _snapshot: snapshot as unknown as Json,
        _days: Number(days),
      });
      if (error) throw error;
      const res = data as { request_id: string; token: string; expires_at: string };
      setLink({ url: `${window.location.origin}/assinar/${res.token}`, expiresAt: res.expires_at });
      toast.success("Link de assinatura criado");
      await load();
      onChanged();
    } catch (err) {
      toast.error("Não foi possível criar o link", { description: errorMessage(err) });
    } finally {
      setCreating(false);
    }
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success("Link copiado");
    } catch {
      toast.error("Não foi possível copiar. Selecione o texto e copie manualmente.");
    }
  }

  function openWhatsapp() {
    if (!link || !target) return;
    const phone = whatsappNumber(target.professionalPhone);
    const first = target.professionalName.split(" ")[0];
    const text =
      `Olá, ${first}! Segue o link para assinar ${target.label} pelo celular. ` +
      `Você vai precisar do seu CPF. O link vale até ${formatAnyDateBR(link.expiresAt)}.\n${link.url}`;
    const url = `https://wa.me/${phone ?? ""}?text=${encodeURIComponent(text)}`;
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function cancel(r: SignatureRequest) {
    const ok = await confirm({
      title: "Cancelar este link?",
      description: "Quem tiver o endereço não conseguirá mais assinar por ele.",
      confirmLabel: "Cancelar link",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (!ok) return;
    const { error } = await supabase.rpc("cancel_signature_request", { _request_id: r.id });
    if (error) { toast.error("Não foi possível cancelar", { description: error.message }); return; }
    toast.success("Link cancelado");
    setLink(null);
    await load();
    onChanged();
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !creating) onOpenChange(false); }}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-serif">
            <PenLine className="h-5 w-5 text-primary-ink" aria-hidden="true" /> Assinatura pelo celular
          </DialogTitle>
          <DialogDescription>
            {target?.professionalName} assina {target?.label} pelo celular, com o dedo, depois de confirmar o CPF.
          </DialogDescription>
        </DialogHeader>

        {signed ? (
          <div className="rounded-lg border border-success/40 bg-success/10 p-4 text-sm">
            <p className="font-medium text-success-ink">
              Assinado em {formatAnyDateBR(signed.signed_at)} por {signed.signer_name}.
            </p>
            <p className="mt-1 text-muted-foreground">
              O PDF assinado está nos anexos do contrato, com o selo "Assinado". CPF {signed.signer_cpf_masked}.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {isLocal && (
              <p className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
                Você está no endereço local. O link gerado aqui só abre neste computador. Para enviar ao profissional,
                gere o link pelo endereço publicado do sistema.
              </p>
            )}

            {link ? (
              <div className="space-y-3 rounded-lg border p-3">
                <Label htmlFor="sig-link">Link para o profissional (válido até {formatAnyDateBR(link.expiresAt)})</Label>
                <Input id="sig-link" readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} />
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" onClick={copy}>
                    <Copy className="mr-2 h-4 w-4" /> Copiar link
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={openWhatsapp}>
                    <MessageCircle className="mr-2 h-4 w-4" /> Abrir no WhatsApp
                  </Button>
                  <Button type="button" size="sm" variant="ghost" asChild>
                    <a href={link.url} target="_blank" rel="noopener noreferrer">
                      <ExternalLink className="mr-2 h-4 w-4" /> Pré-visualizar
                    </a>
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Este endereço só aparece agora. Se perder, gere outro: o anterior é cancelado.
                  {!whatsappNumber(target?.professionalPhone ?? null) && " O profissional está sem telefone válido no cadastro; o WhatsApp abre sem destinatário."}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="space-y-2 sm:max-w-[14rem]">
                  <Label htmlFor="sig-days">O link vale por</Label>
                  <Select value={days} onValueChange={setDays}>
                    <SelectTrigger id="sig-days"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {[1, 3, 7, 15, 30].map((d) => (
                        <SelectItem key={d} value={String(d)}>{d === 1 ? "1 dia" : `${d} dias`}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {options}
                {pending && (
                  <p className="text-sm text-muted-foreground">
                    Há um link aguardando assinatura, válido até {formatAnyDateBR(pending.expires_at)}. O endereço não pode
                    ser mostrado de novo: se precisar reenviar, gere um novo.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="space-y-2">
          <h3 className="font-serif text-lg">Histórico</h3>
          {loading ? (
            <p className="text-sm text-muted-foreground">Carregando…</p>
          ) : requests.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum link gerado ainda.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {requests.map((r) => {
                const expired = r.status === "pendente" && new Date(r.expires_at) <= new Date();
                return (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                    <div className="space-y-0.5">
                      <p>Criado em {formatAnyDateBR(r.created_at)} · vale até {formatAnyDateBR(r.expires_at)}</p>
                      {r.first_viewed_at && r.status === "pendente" && (
                        <p className="text-xs text-muted-foreground">Aberto pelo profissional em {formatAnyDateBR(r.first_viewed_at)}.</p>
                      )}
                      {r.locked_at && <p className="text-xs text-destructive">Bloqueado por tentativas de CPF.</p>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant={r.status === "assinado" ? "success" : r.status === "pendente" && !expired ? "warning" : "outline"}>
                        {expired ? "Expirado" : STATUS_LABEL[r.status] ?? r.status}
                      </Badge>
                      {r.status === "pendente" && !expired && (
                        <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void cancel(r)}>
                          Cancelar
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={creating}>
            Fechar
          </Button>
          {!signed && !link && (
            <Button type="button" onClick={() => void create()} disabled={creating || optionsInvalid}>
              {creating ? "Gerando..." : pending ? "Gerar novo link" : "Gerar link de assinatura"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
