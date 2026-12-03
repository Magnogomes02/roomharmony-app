import { useCallback, useEffect, useMemo, useState } from "react";
import { FileDown, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { useConfirm } from "@/components/ConfirmDialog";
import { generateAddendumPdf, type ContractPdfData } from "@/lib/contractPdf";
import { formatDateOnlyBR, parseDateOnlyLocal, toDateOnlyString } from "@/lib/dateOnly";

type Addendum = Tables<"contract_addenda">;

export interface AddendumContract {
  id: string;
  professional_id: string;
  professional_name: string;
  monthly_value: number;
  start_date: string;
  end_date: string | null;
}

interface Props {
  /** Contrato que recebe o aditivo; null mantém o diálogo fechado. */
  contract: AddendumContract | null;
  /** Mês de vigência sugerido (YYYY-MM-01), por exemplo o primeiro mês da renovação. */
  initialMonth?: string | null;
  /** Dados do contrato para montar o PDF do aditivo. */
  buildPdfData: () => ContractPdfData | null;
  onOpenChange: (open: boolean) => void;
  /** Chamado depois de criar ou cancelar um aditivo, para a lista recarregar. */
  onChanged: () => void;
}

function brl(v: number) {
  return Number(v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function parseNum(v: string): number {
  return Number(v.trim().replace(",", "."));
}

function monthLabel(firstOfMonth: string): string {
  const [y, m] = firstOfMonth.split("-").map(Number);
  const s = new Date(y, (m || 1) - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function firstOfMonthString(date: Date): string {
  return toDateOnlyString(new Date(date.getFullYear(), date.getMonth(), 1));
}

/** Do mês atual até o primeiro mês da renovação (ou 12 meses, sem data fim). */
function monthOptions(endDate: string | null): string[] {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  let last: Date;
  if (endDate) {
    const end = parseDateOnlyLocal(endDate);
    last = new Date(end.getFullYear(), end.getMonth() + 1, 1);
  } else {
    last = new Date(first.getFullYear(), first.getMonth() + 12, 1);
  }
  const out: string[] = [];
  for (let d = first; d <= last && out.length < 36; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    out.push(firstOfMonthString(d));
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function ContractAddendumDialog({ contract, initialMonth, buildPdfData, onOpenChange, onChanged }: Props) {
  const { confirm, prompt } = useConfirm();
  const [addenda, setAddenda] = useState<Addendum[]>([]);
  const [loading, setLoading] = useState(false);
  const [month, setMonth] = useState("");
  const [percent, setPercent] = useState("");
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const open = !!contract;
  const current = contract ? Number(contract.monthly_value) : 0;
  const months = useMemo(() => monthOptions(contract?.end_date ?? null), [contract?.end_date]);
  const pending = addenda.find((a) => a.status !== "cancelado" && !a.applied_to_contract) ?? null;

  const loadAddenda = useCallback(async (contractId: string) => {
    setLoading(true);
    const { data, error } = await supabase
      .from("contract_addenda")
      .select("*")
      .eq("contract_id", contractId)
      .order("addendum_number", { ascending: false });
    if (error) toast.error("Erro ao carregar aditivos", { description: error.message });
    setAddenda((data as Addendum[]) ?? []);
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!contract) return;
    setPercent("");
    setValue("");
    setNotes("");
    setAddenda([]);
    const options = monthOptions(contract.end_date);
    const wanted = initialMonth && options.includes(initialMonth) ? initialMonth : options[0] ?? "";
    setMonth(wanted);
    void loadAddenda(contract.id);
    // reinicia somente quando o contrato (ou o mês sugerido) muda
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract?.id, initialMonth]);

  function onPercentChange(v: string) {
    setPercent(v);
    const n = parseNum(v);
    if (v.trim() === "" || Number.isNaN(n)) { setValue(""); return; }
    setValue((current * (1 + n / 100)).toFixed(2));
  }

  function onValueChange(v: string) {
    setValue(v);
    const n = parseNum(v);
    if (v.trim() === "" || Number.isNaN(n) || current <= 0) { setPercent(""); return; }
    setPercent(((n / current - 1) * 100).toFixed(2));
  }

  const newValue = parseNum(value);
  const validValue = value.trim() !== "" && Number.isFinite(newValue) && newValue > 0;
  const diff = validValue ? newValue - current : 0;
  const pctShown = validValue && current > 0 ? (newValue / current - 1) * 100 : null;

  /** Gera o PDF do aditivo, anexa ao contrato (se ainda não houver) e devolve o arquivo. */
  async function buildAndAttach(a: Addendum): Promise<{ blob: Blob; fileName: string }> {
    if (!contract) throw new Error("Contrato não carregado.");
    const pdfData = buildPdfData();
    if (!pdfData) throw new Error("Dados incompletos do contrato para gerar o PDF.");
    const { blob, fileName } = await generateAddendumPdf({
      contract: pdfData,
      addendum: {
        number: a.addendum_number,
        effective_month: a.effective_month,
        previous_value: Number(a.previous_value),
        new_value: Number(a.new_value),
        percent: a.percent == null ? null : Number(a.percent),
      },
    });

    if (!a.attachment_id) {
      const { data: { user } } = await supabase.auth.getUser();
      const path = `${contract.professional_id}/${Date.now()}-${fileName}`;
      const up = await supabase.storage
        .from("contract-attachments")
        .upload(path, blob, { contentType: "application/pdf" });
      if (up.error) throw up.error;
      const ins = await supabase
        .from("contract_attachments")
        .insert({
          professional_id: contract.professional_id,
          contract_id: contract.id,
          file_name: fileName,
          file_path: path,
          mime_type: "application/pdf",
          size_bytes: blob.size,
          uploaded_by: user?.id ?? null,
          kind: "aditivo",
        })
        .select("id")
        .single();
      if (ins.error) throw ins.error;
      const link = await supabase
        .from("contract_addenda")
        .update({ attachment_id: ins.data.id })
        .eq("id", a.id);
      if (link.error) throw link.error;
    }
    return { blob, fileName };
  }

  async function submit() {
    if (!contract) return;
    if (!month) { toast.error("Escolha o mês em que o novo valor passa a valer."); return; }
    if (!validValue) { toast.error("Informe o percentual ou o novo valor mensal."); return; }
    if (Math.abs(diff) < 0.005) { toast.error("O novo valor é igual ao valor atual."); return; }
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc("create_contract_addendum", {
        _contract_id: contract.id,
        _effective_month: month,
        _new_value: Number(newValue.toFixed(2)),
        _notes: notes.trim() || undefined,
      });
      if (error) throw error;
      const res = data as {
        addendum_id: string; addendum_number: number; applied_now: boolean;
        receivables_updated: number; receivables_partial_kept: number; receivables_received_kept: number;
      };

      const { data: row } = await supabase
        .from("contract_addenda").select("*").eq("id", res.addendum_id).single();

      let pdfOk = true;
      if (row) {
        try {
          const file = await buildAndAttach(row as Addendum);
          saveBlob(file.blob, file.fileName);
        } catch (err) {
          pdfOk = false;
          toast.warning("Aditivo criado, mas o PDF não foi gerado", {
            description: `${errorMessage(err)} Use o botão de PDF no histórico para tentar de novo.`,
          });
        }
      }

      const kept = res.receivables_partial_kept + res.receivables_received_kept;
      toast.success(`${res.addendum_number}º aditivo criado`, {
        description: [
          `${res.receivables_updated} recebível(is) com o valor novo.`,
          kept > 0 ? `${kept} já com pagamento permanecem no valor anterior.` : null,
          res.applied_now
            ? "O valor do contrato já foi atualizado."
            : `O valor do contrato muda em ${monthLabel(month).toLowerCase()}.`,
          pdfOk ? "O PDF foi baixado e anexado ao contrato." : null,
        ].filter(Boolean).join(" "),
      });
      setPercent("");
      setValue("");
      setNotes("");
      await loadAddenda(contract.id);
      onChanged();
    } catch (err) {
      toast.error("Não foi possível criar o aditivo", { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  async function downloadAddendum(a: Addendum) {
    if (!contract) return;
    setBusyId(a.id);
    try {
      if (a.attachment_id) {
        const att = await supabase
          .from("contract_attachments").select("file_path,file_name").eq("id", a.attachment_id).maybeSingle();
        if (att.data) {
          const signed = await supabase.storage
            .from("contract-attachments")
            .createSignedUrl(att.data.file_path, 60, { download: att.data.file_name });
          if (!signed.error && signed.data) {
            window.open(signed.data.signedUrl, "_blank");
            return;
          }
        }
      }
      const file = await buildAndAttach(a);
      saveBlob(file.blob, file.fileName);
      await loadAddenda(contract.id);
    } catch (err) {
      toast.error("Erro ao gerar o PDF do aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  async function cancelPending(a: Addendum) {
    if (!contract) return;
    const reason = await prompt({
      title: `Cancelar o ${a.addendum_number}º aditivo?`,
      description: `Os recebíveis que receberam ${brl(Number(a.new_value))} e ainda não têm pagamento voltam para ${brl(Number(a.previous_value))}.`,
      inputLabel: "Motivo (opcional)",
      required: false,
      confirmLabel: "Cancelar aditivo",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (reason === null) return;
    setBusyId(a.id);
    try {
      const { data, error } = await supabase.rpc("cancel_contract_addendum", {
        _addendum_id: a.id,
        _reason: reason.trim() || undefined,
      });
      if (error) throw error;
      const res = data as { receivables_restored: number };
      toast.success("Aditivo cancelado", {
        description: `${res.receivables_restored} recebível(is) voltaram ao valor anterior.`,
      });
      await loadAddenda(contract.id);
      onChanged();
    } catch (err) {
      toast.error("Não foi possível cancelar o aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !saving) onOpenChange(false); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-serif">
            <TrendingUp className="h-5 w-5 text-primary-ink" aria-hidden="true" /> Aditivo de reajuste
          </DialogTitle>
          <DialogDescription>
            {contract?.professional_name} · valor atual {brl(current)} · contrato
            {contract?.end_date ? ` até ${formatDateOnlyBR(contract.end_date)}` : " sem data fim"}
          </DialogDescription>
        </DialogHeader>

        {pending ? (
          <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
            <p className="font-medium">
              Reajuste programado: {brl(Number(pending.new_value))} a partir de {monthLabel(pending.effective_month).toLowerCase()}.
            </p>
            <p className="text-muted-foreground">
              Só pode haver um reajuste programado por vez. O valor do contrato troca sozinho no mês de vigência.
              Para criar outro, cancele este antes.
            </p>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => { e.preventDefault(); void submit(); }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="adt-percent">Percentual (%)</Label>
                <Input
                  id="adt-percent" type="number" step="0.01" inputMode="decimal"
                  value={percent} onChange={(e) => onPercentChange(e.target.value)}
                  placeholder="0,00"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="adt-value">Novo valor mensal (R$)</Label>
                <Input
                  id="adt-value" type="number" step="0.01" min="0" inputMode="decimal"
                  value={value} onChange={(e) => onValueChange(e.target.value)}
                  placeholder="0,00"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="adt-month">Vale a partir de</Label>
                <Select value={month} onValueChange={setMonth}>
                  <SelectTrigger id="adt-month"><SelectValue placeholder="Mês" /></SelectTrigger>
                  <SelectContent>
                    {months.map((m) => (
                      <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <p className="text-xs text-muted-foreground" aria-live="polite">
              {validValue && Math.abs(diff) >= 0.005 ? (
                <>
                  {brl(current)} → <strong className="text-foreground">{brl(newValue)}</strong> ({diff > 0 ? "+" : "−"}
                  {brl(Math.abs(diff))} por mês{pctShown != null ? `, ${diff > 0 ? "+" : "−"}${Math.abs(pctShown).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%` : ""}).
                  Preencher um dos campos calcula o outro; o valor em reais é o que vale.
                </>
              ) : (
                "Preencha o percentual ou o novo valor: um calcula o outro."
              )}
            </p>

            <div className="space-y-2">
              <Label htmlFor="adt-notes">Observações internas (não vão no PDF)</Label>
              <Textarea
                id="adt-notes" rows={2} value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Ex.: reajuste anual combinado por WhatsApp"
              />
            </div>

            <p className="text-xs text-muted-foreground">
              Recebíveis do contrato sem nenhum pagamento, a partir do mês escolhido, passam ao valor novo.
              Os que já têm pagamento parcial ou total ficam como estão. O PDF do aditivo é baixado
              e anexado ao contrato para assinatura.
            </p>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                Fechar
              </Button>
              <Button type="submit" disabled={saving || !validValue || Math.abs(diff) < 0.005 || !month}>
                {saving ? "Criando aditivo..." : "Criar aditivo e gerar PDF"}
              </Button>
            </DialogFooter>
          </form>
        )}

        <div className="space-y-2">
          <h3 className="font-serif text-lg">Histórico de aditivos</h3>
          {loading ? (
            <p className="text-sm text-muted-foreground">Carregando…</p>
          ) : addenda.length === 0 ? (
            <p className="text-sm text-muted-foreground">Este contrato ainda não tem aditivos.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Nº</TableHead>
                    <TableHead>Vigência</TableHead>
                    <TableHead>Reajuste</TableHead>
                    <TableHead>Situação</TableHead>
                    <TableHead className="text-right">Ações</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {addenda.map((a) => {
                    const cancelled = a.status === "cancelado";
                    return (
                      <TableRow key={a.id} className={cancelled ? "text-muted-foreground" : undefined}>
                        <TableCell>{a.addendum_number}º</TableCell>
                        <TableCell>{monthLabel(a.effective_month)}</TableCell>
                        <TableCell>
                          {brl(Number(a.previous_value))} → {brl(Number(a.new_value))}
                          {a.percent != null && (
                            <span className="text-xs text-muted-foreground">
                              {" "}({Number(a.percent) > 0 ? "+" : "−"}{Math.abs(Number(a.percent)).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%)
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {cancelled ? (
                            <Badge variant="outline">Cancelado</Badge>
                          ) : a.applied_to_contract ? (
                            <Badge variant="success">Em vigor</Badge>
                          ) : (
                            <Badge variant="warning">Programado</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              type="button" size="icon" variant="ghost"
                              title="Baixar PDF do aditivo" aria-label={`Baixar PDF do ${a.addendum_number}º aditivo`}
                              disabled={busyId === a.id}
                              onClick={() => void downloadAddendum(a)}
                            >
                              <FileDown className="h-4 w-4" />
                            </Button>
                            {!cancelled && !a.applied_to_contract && (
                              <Button
                                type="button" size="sm" variant="ghost"
                                className="text-destructive hover:text-destructive"
                                disabled={busyId === a.id}
                                onClick={() => void cancelPending(a)}
                              >
                                Cancelar
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
