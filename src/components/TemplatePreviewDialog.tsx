import DOMPurify from "dompurify";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import type { SignatureSettings } from "@/lib/contractTemplates";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  bodyHtml: string;
  signature: SignatureSettings;
}

/** Folha A4 com o texto do modelo, usada nos modelos de contrato e de aditivo. */
export function TemplatePreviewDialog({ open, onOpenChange, title, bodyHtml, signature }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[900px] max-h-[92vh] overflow-y-auto bg-muted/40">
        <DialogHeader>
          <DialogTitle className="font-serif">Pré-visualização A4</DialogTitle>
          <DialogDescription>
            Renderização aproximada do conteúdo. As variáveis aparecem como {"{{NOME}}"} —
            no PDF final elas serão substituídas pelos dados do contrato.
          </DialogDescription>
        </DialogHeader>
        <div
          className="mx-auto bg-white text-black shadow-md"
          style={{ width: "210mm", minHeight: "297mm", padding: "25mm 20mm", boxSizing: "border-box" }}
        >
          {title && (
            <h1 className="mb-6 text-center text-xl font-bold uppercase">{title}</h1>
          )}
          <div
            className="prose prose-sm max-w-none [&_p]:my-2 [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_h1]:font-bold [&_h2]:font-bold [&_h3]:font-bold [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-6 [&_ol]:pl-6"
            style={{ textAlign: "justify" }}
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(bodyHtml || "<p><em>(modelo vazio)</em></p>") }}
          />
          <div
            className="mt-10 border-t border-dashed border-muted-foreground/50 pt-3 text-center text-xs text-muted-foreground"
            style={{ minHeight: `${signature.reserved_height_mm}mm` }}
          >
            Espaço reservado para o bloco de assinaturas ({signature.layout === "side_by_side" ? "lado a lado" : "empilhado"} · {signature.reserved_height_mm}mm)
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Fechar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
