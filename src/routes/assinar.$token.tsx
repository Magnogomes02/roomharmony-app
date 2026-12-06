import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, CheckCircle2, Download, Eraser, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SignaturePad, type SignaturePadHandle } from "@/components/SignaturePad";
import { renderSnapshotPdf, snapshotToBlocks, type PdfRun, type SignatureSnapshot } from "@/lib/contractPdf";
import { openSignatureSession, submitSignature } from "@/lib/signature.functions";

export const Route = createFileRoute("/assinar/$token")({
  head: () => ({
    meta: [
      { title: "Assinatura de documento" },
      // o endereço contém o código de acesso: não indexar nem repassar a outros sites
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: SignaturePage,
});

type Step = "cpf" | "read" | "sign" | "done" | "blocked";

function maskCpf(v: string): string {
  const d = v.replace(/\D/g, "").slice(0, 11);
  const p = [d.slice(0, 3), d.slice(3, 6), d.slice(6, 9), d.slice(9, 11)];
  if (d.length <= 3) return p[0];
  if (d.length <= 6) return `${p[0]}.${p[1]}`;
  if (d.length <= 9) return `${p[0]}.${p[1]}.${p[2]}`;
  return `${p[0]}.${p[1]}.${p[2]}-${p[3]}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => {
      const s = String(r.result ?? "");
      resolve(s.slice(s.indexOf(",") + 1));
    };
    r.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
    r.readAsDataURL(blob);
  });
}

function pdfBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: "application/pdf" });
}

function Runs({ runs }: { runs?: PdfRun[] }) {
  return (
    <>
      {(runs ?? []).map((r, i) => (
        <span
          key={i}
          className={[r.bold ? "font-semibold" : "", r.italic ? "italic" : "", r.underline ? "underline" : ""].join(" ")}
        >
          {r.text}
        </span>
      ))}
    </>
  );
}

function DocumentBody({ snapshot }: { snapshot: SignatureSnapshot }) {
  const blocks = useMemo(() => snapshotToBlocks(snapshot), [snapshot]);
  return (
    <div className="min-w-0 space-y-3 break-words text-[0.95rem] leading-relaxed">
      <h2 className="text-center font-serif text-xl">{snapshot.title}</h2>
      {blocks.map((b, i) => {
        const align = b.align === "center" ? "text-center" : b.align === "right" ? "text-right" : b.align === "justify" ? "text-justify" : "";
        if (b.kind === "heading") {
          return <h3 key={i} className={`font-serif text-lg ${align}`}><Runs runs={b.runs} /></h3>;
        }
        if (b.kind === "para") {
          return <p key={i} className={`whitespace-pre-line ${align}`}><Runs runs={b.runs} /></p>;
        }
        if (b.kind === "list") {
          const Tag = b.listOrdered ? "ol" : "ul";
          return (
            <Tag key={i} className={`ml-5 space-y-1 ${b.listOrdered ? "list-decimal" : "list-disc"}`}>
              {(b.items ?? []).map((it, j) => <li key={j}><Runs runs={it} /></li>)}
            </Tag>
          );
        }
        if (b.kind === "hr") return <hr key={i} className="border-border" />;
        return null; // blocos de assinatura e quebras de página não aparecem na leitura
      })}
    </div>
  );
}

const TOTAL_STEPS = 3;

/** Cabeçalho de cada passo: onde a pessoa está, o que fazer agora e uma linha de apoio. */
function StepHeader({
  n, title, headingRef, children,
}: { n: number; title: string; headingRef: RefObject<HTMLHeadingElement | null>; children?: ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium text-primary-ink">Passo {n} de {TOTAL_STEPS}</p>
      <h1 ref={headingRef} tabIndex={-1} className="font-serif text-2xl outline-none">{title}</h1>
      {children && <p className="text-sm text-muted-foreground">{children}</p>}
    </div>
  );
}

/** Faixa fixa no pé da tela: a ação principal fica sempre à vista, sem precisar rolar. */
function ActionBar({ error, hint, children }: { error?: string | null; hint?: string | null; children: ReactNode }) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-10 border-t bg-background px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
      <div className="mx-auto w-full max-w-xl space-y-2">
        {error ? (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        ) : hint ? (
          <p className="text-center text-sm text-muted-foreground">{hint}</p>
        ) : null}
        {children}
      </div>
    </div>
  );
}

function SignaturePage() {
  const { token } = Route.useParams();
  const [step, setStep] = useState<Step>("cpf");
  const [cpf, setCpf] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<SignatureSnapshot | null>(null);
  const [signerName, setSignerName] = useState("");
  const [documentType, setDocumentType] = useState<"contrato" | "aditivo">("contrato");
  const [companySigns, setCompanySigns] = useState(false);
  const [agree, setAgree] = useState(false);
  const [hasInk, setHasInk] = useState(false);
  // o aviso "Assine aqui" some assim que o dedo toca o quadro, sem esperar o primeiro traço terminar
  const [touched, setTouched] = useState(false);
  const [finalFile, setFinalFile] = useState<{ blob: Blob; fileName: string } | null>(null);
  const pad = useRef<SignaturePadHandle>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // cada passo abre no topo, com o título em foco: sem isso o navegador mantém a rolagem do passo anterior
  useEffect(() => {
    window.scrollTo(0, 0);
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);

  const docLabel = documentType === "aditivo" ? "aditivo" : "contrato";
  const clinic = snapshot?.branding.clinic_name?.trim();
  const signHint = !hasInk
    ? "Faça a sua assinatura no quadro acima."
    : !agree
      ? "Marque a caixa “Li o documento e concordo” para continuar."
      : null;

  async function unlock(e: React.FormEvent) {
    e.preventDefault();
    if (cpf.replace(/\D/g, "").length !== 11) { setError("Informe os 11 números do CPF."); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await openSignatureSession({ data: { token, cpf } });
      if (!res.ok) {
        setError(res.message);
        // erro passageiro ou CPF errado: continua na mesma tela para tentar de novo
        if (res.code !== "cpf_mismatch" && res.code !== "server" && res.code !== "invalid") setStep("blocked");
        return;
      }
      setSnapshot(res.snapshot);
      setSignerName(res.signerName);
      setDocumentType(res.documentType);
      setCompanySigns(res.companySigns);
      setStep("read");
    } catch {
      setError("Não foi possível conferir agora. Verifique a conexão e tente de novo.");
    } finally {
      setBusy(false);
    }
  }

  async function sign() {
    if (!snapshot) return;
    const img = pad.current?.toImage();
    if (!img) { setError("Faça a sua assinatura no quadro."); return; }
    if (!agree) { setError("Marque que leu e concorda com o documento."); return; }
    setBusy(true);
    setError(null);
    try {
      const file = await renderSnapshotPdf(snapshot, { locatarioSignature: img });
      const pdfBase64 = await blobToBase64(file.blob);
      const res = await submitSignature({ data: { token, cpf, pdfBase64, signatureImage: img } });
      if (!res.ok) {
        setError(res.message);
        const retry = ["cpf_mismatch", "server", "invalid", "company_signature"].includes(res.code);
        if (!retry) setStep("blocked");
        return;
      }
      // com a assinatura digital da empresa, a cópia do profissional é a que o servidor assinou
      setFinalFile(res.signedPdfBase64 ? { blob: pdfBlob(res.signedPdfBase64), fileName: file.fileName } : file);
      setStep("done");
    } catch {
      setError("Não foi possível enviar agora. Verifique a conexão e tente de novo; a sua assinatura não foi perdida.");
    } finally {
      setBusy(false);
    }
  }

  function downloadCopy() {
    if (!finalFile) return;
    const url = URL.createObjectURL(finalFile.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = finalFile.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const hasBar = step === "read" || step === "sign";

  return (
    <div className="min-h-dvh bg-background">
      <main className={`mx-auto w-full max-w-xl px-4 py-6 sm:py-10${hasBar ? " pb-44" : ""}`}>
        <header className="mb-4 flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary-ink" aria-hidden="true" />
          <p className="font-serif text-lg">{clinic || "Assinatura de documento"}</p>
        </header>

        {step === "cpf" && (
          <div className="space-y-4">
            <StepHeader n={1} title="Confirme o seu CPF" headingRef={headingRef}>
              Digite o CPF do seu cadastro na clínica para ler e assinar o documento.
            </StepHeader>
            <Card>
              <CardContent className="p-5 sm:p-6">
                <form onSubmit={unlock} className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="cpf">CPF</Label>
                    <Input
                      id="cpf" value={cpf} onChange={(e) => setCpf(maskCpf(e.target.value))}
                      inputMode="numeric" autoComplete="off" placeholder="000.000.000-00"
                      className="h-12 text-lg" aria-describedby={error ? "cpf-error" : undefined}
                    />
                  </div>
                  {error && <p id="cpf-error" role="alert" className="text-sm text-destructive">{error}</p>}
                  <Button type="submit" size="lg" className="h-12 w-full" disabled={busy}>
                    {busy ? "Conferindo..." : "Continuar"}
                  </Button>
                </form>
              </CardContent>
            </Card>
          </div>
        )}

        {step === "read" && snapshot && (
          <>
            <div className="space-y-4">
              <StepHeader n={2} title="Leia o documento" headingRef={headingRef}>
                Leia com atenção. Quando terminar, toque no botão “Li o documento, quero assinar”.
              </StepHeader>
              <Card>
                <CardContent className="p-5 sm:p-6">
                  <DocumentBody snapshot={snapshot} />
                </CardContent>
              </Card>
            </div>
            <ActionBar>
              <Button size="lg" className="h-12 w-full" onClick={() => { setError(null); setStep("sign"); }}>
                Li o documento, quero assinar
              </Button>
            </ActionBar>
          </>
        )}

        {step === "sign" && snapshot && (
          <>
            <div className="space-y-5">
              <div className="space-y-3">
                <button
                  type="button" disabled={busy}
                  onClick={() => { setError(null); setStep("read"); }}
                  className="inline-flex min-h-10 items-center gap-1 text-sm text-primary-ink underline-offset-4 hover:underline disabled:opacity-50"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Rever o documento
                </button>
                <StepHeader n={3} title="Assine com o dedo" headingRef={headingRef}>
                  <strong className="text-foreground">{signerName}</strong> assina o {docLabel}. Desenhe a sua assinatura no quadro.
                </StepHeader>
              </div>

              <div>
                <div
                  className="relative overflow-hidden rounded-lg border-2 border-dashed border-border bg-card"
                  onPointerDown={() => setTouched(true)}
                >
                  <SignaturePad ref={pad} onChange={setHasInk} height={200} />
                  {!hasInk && !touched && (
                    <span aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-content-center text-sm text-muted-foreground">
                      Assine aqui com o dedo
                    </span>
                  )}
                </div>
                <div className="mt-2 flex justify-end">
                  <Button
                    type="button" variant="outline" size="sm" className="max-md:min-h-10"
                    onClick={() => { pad.current?.clear(); setTouched(false); }}
                  >
                    <Eraser className="mr-2 h-4 w-4" /> Limpar
                  </Button>
                </div>
              </div>

              <label htmlFor="agree" className="flex cursor-pointer items-start gap-3 rounded-lg border bg-card p-3">
                <Checkbox id="agree" checked={agree} onCheckedChange={(v) => setAgree(v === true)} className="mt-0.5 h-5 w-5" />
                <span className="text-sm leading-snug">
                  <span className="font-medium">Li o {docLabel} e concordo com o seu conteúdo.</span>
                  <span className="mt-1 block text-muted-foreground">
                    A assinatura fica registrada com data, hora e dados do seu aparelho.
                  </span>
                </span>
              </label>

              {companySigns && (
                <p className="flex items-start gap-2 text-sm text-muted-foreground">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary-ink" aria-hidden="true" />
                  <span>
                    {clinic || "A clínica"} também assina com certificado digital. A cópia que você baixar no final
                    terá as duas assinaturas.
                  </span>
                </p>
              )}
            </div>
            <ActionBar error={error} hint={signHint}>
              <Button type="button" size="lg" className="h-12 w-full" onClick={sign} disabled={busy || !hasInk || !agree}>
                {busy ? "Enviando..." : "Assinar e enviar"}
              </Button>
            </ActionBar>
          </>
        )}

        {step === "done" && (
          <Card>
            <CardContent className="space-y-4 p-5 text-center sm:p-6">
              <CheckCircle2 className="mx-auto h-10 w-10 text-success-ink" aria-hidden="true" />
              <h1 ref={headingRef} tabIndex={-1} className="font-serif text-2xl outline-none">Documento assinado</h1>
              <p className="text-sm text-muted-foreground">
                Pronto, {signerName.split(" ")[0]}. O {docLabel} foi assinado e enviado à clínica.
                Você pode guardar uma cópia em PDF.
              </p>
              <Button size="lg" className="h-12 w-full" onClick={downloadCopy}>
                <Download className="mr-2 h-4 w-4" /> Baixar uma cópia (PDF)
              </Button>
            </CardContent>
          </Card>
        )}

        {step === "blocked" && (
          <Card>
            <CardContent className="space-y-3 p-5 sm:p-6">
              <h1 ref={headingRef} tabIndex={-1} className="font-serif text-2xl outline-none">Não foi possível continuar</h1>
              <p role="alert" className="text-sm">{error}</p>
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}
