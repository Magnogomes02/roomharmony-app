import { useCallback, useEffect, useState } from "react";
import { Copy as CopyIcon, Pencil, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConfirm } from "@/components/ConfirmDialog";
import { RichContractEditor } from "@/components/RichContractEditor";
import { TemplatePreviewDialog } from "@/components/TemplatePreviewDialog";
import {
  ADDENDUM_TEMPLATE_INFO, DEFAULT_ADDENDUM_TEMPLATES, addendumTemplateProblems, addendumVariableGroups,
  loadAddendumTemplates, saveAddendumTemplate,
  type AddendumTemplate, type AddendumTemplateKind, type AddendumTemplates,
} from "@/lib/addendumTemplates";
import type { SignatureSettings } from "@/lib/contractTemplates";

const KINDS: AddendumTemplateKind[] = ["turnos_salas", "reajuste"];

/** Preferências: texto dos aditivos de horários e de reajuste. */
export function AddendumTemplatesCard({ canEdit, signature }: { canEdit: boolean; signature: SignatureSettings }) {
  const { confirm } = useConfirm();
  const [templates, setTemplates] = useState<AddendumTemplates | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kind, setKind] = useState<AddendumTemplateKind>("turnos_salas");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<AddendumTemplate>(DEFAULT_ADDENDUM_TEMPLATES.turnos_salas);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setTemplates(await loadAddendumTemplates());
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function openEditor(k: AddendumTemplateKind) {
    if (!templates) return;
    setKind(k);
    setForm({ ...templates[k] });
    setProblems([]);
    setOpen(true);
  }

  async function restore() {
    const ok = await confirm({
      title: "Restaurar o texto original?",
      description: "O texto do editor será trocado pelo original. A troca só vale depois de salvar.",
      confirmLabel: "Restaurar",
    });
    if (!ok) return;
    setForm({ ...DEFAULT_ADDENDUM_TEMPLATES[kind] });
    setProblems([]);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const found = addendumTemplateProblems(kind, form);
    setProblems(found);
    if (found.length) return;
    setSaving(true);
    try {
      await saveAddendumTemplate(kind, form);
      await load();
      toast.success("Modelo de aditivo salvo");
      setOpen(false);
    } catch (err) {
      const message = typeof err === "object" && err && "message" in err ? String(err.message) : String(err);
      toast.error("Erro ao salvar o modelo", { description: message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="font-serif">Modelos de aditivo</CardTitle>
          <CardDescription>
            Texto usado nos aditivos gerados em Contratos. As mudanças valem para os próximos PDFs e
            links de assinatura; documentos já assinados não mudam.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loadError ? (
            <div className="flex flex-wrap items-center gap-3 text-sm text-destructive" role="alert">
              {loadError}
              <Button size="sm" variant="outline" onClick={() => void load()}>Tentar de novo</Button>
            </div>
          ) : (
            <ul className="divide-y rounded-md border">
              {KINDS.map((k) => (
                <li key={k} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <span className="font-medium">{ADDENDUM_TEMPLATE_INFO[k].name}</span>
                    <p className="text-xs text-muted-foreground">{ADDENDUM_TEMPLATE_INFO[k].description}</p>
                  </div>
                  {canEdit && (
                    <Button
                      size="icon" variant="ghost" title="Editar" disabled={!templates}
                      aria-label={`Editar: ${ADDENDUM_TEMPLATE_INFO[k].name}`}
                      onClick={() => openEditor(k)}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">Editar {ADDENDUM_TEMPLATE_INFO[kind].name.toLowerCase()}</DialogTitle>
            <DialogDescription>{ADDENDUM_TEMPLATE_INFO[kind].description}</DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="grid gap-4 md:grid-cols-3">
            <div className="min-w-0 space-y-4 md:col-span-2">
              <div className="space-y-2">
                <Label htmlFor="f-titulo-aditivo">Título do aditivo *</Label>
                <Input
                  id="f-titulo-aditivo" value={form.title} maxLength={250}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label>Corpo completo do aditivo *</Label>
                <RichContractEditor
                  value={form.body_html}
                  onChange={(html) => setForm((f) => ({ ...f, body_html: html }))}
                  onPreview={() => setPreviewOpen(true)}
                  variableGroups={addendumVariableGroups(kind)}
                  assistant={false}
                />
              </div>
              <Button type="button" size="sm" variant="outline" onClick={() => void restore()}>
                <RotateCcw className="mr-2 h-4 w-4" /> Restaurar texto original
              </Button>
            </div>

            <div className="space-y-2 md:col-span-1">
              <Label>Variáveis disponíveis</Label>
              <div className="max-h-[60vh] space-y-3 overflow-y-auto rounded-md border p-2 text-xs">
                {addendumVariableGroups(kind).map((g) => (
                  <div key={g.group}>
                    <p className="px-1 font-medium text-muted-foreground">{g.group}</p>
                    <ul className="space-y-1">
                      {g.items.map((v) => (
                        <li key={v.key} className="flex items-start justify-between gap-2 rounded p-1 hover:bg-muted">
                          <div className="min-w-0">
                            <code className="break-all font-mono">{`{{${v.key}}}`}</code>
                            <div className="text-[10px] text-muted-foreground">{v.description}</div>
                          </div>
                          <Button
                            type="button" size="icon" variant="ghost" className="h-6 w-6 shrink-0"
                            title="Copiar" aria-label={`Copiar ${v.key}`}
                            onClick={() => {
                              void navigator.clipboard.writeText(`{{${v.key}}}`);
                              toast.success("Copiado");
                            }}
                          >
                            <CopyIcon className="h-3 w-3" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>

            {problems.length > 0 && (
              <ul className="list-disc space-y-1 rounded-md border border-destructive/40 p-3 pl-8 text-sm text-destructive md:col-span-3" role="alert">
                {problems.map((p) => <li key={p}>{p}</li>)}
              </ul>
            )}

            <DialogFooter className="md:col-span-3">
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
              <Button type="submit" disabled={saving}>{saving ? "Salvando..." : "Salvar modelo"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <TemplatePreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        title={form.title}
        bodyHtml={form.body_html}
        signature={signature}
      />
    </>
  );
}
