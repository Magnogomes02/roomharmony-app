import { useCallback, useEffect, useRef, useState } from "react";
import { FileDown, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConfirm } from "@/components/ConfirmDialog";
import {
  getCertificateStatus, removeCertificate, saveCertificate, testCertificate, type CertificateStatus,
} from "@/lib/certificate.functions";

const DAY = 86_400_000;
const WARN_DAYS = 30;

const onlyDigits = (v?: string | null) => (v ?? "").replace(/\D/g, "");

function formatDocument(doc: string | null): string {
  if (!doc) return "não informado";
  if (doc.length === 14) return doc.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5");
  return `***.${doc.slice(3, 6)}.${doc.slice(6, 9)}-**`;
}

const formatDay = (iso: string) => new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Recife" });

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => {
      const s = String(r.result ?? "");
      resolve(s.slice(s.indexOf(",") + 1));
    };
    r.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
    r.readAsDataURL(file);
  });
}

/** Certificado digital A1 da empresa, usado quando o profissional assina pelo celular. */
export function CompanyCertificateSection({ clinicCnpj }: { clinicCnpj?: string }) {
  const { confirm: ask } = useConfirm();
  const [status, setStatus] = useState<CertificateStatus | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await getCertificateStatus());
    } catch {
      setStatus({ ok: false, message: "Não foi possível consultar o certificado agora." });
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const certificate = status?.ok ? status.certificate : null;
  const keyConfigured = status?.ok ? status.keyConfigured : false;
  const daysLeft = certificate ? Math.floor((new Date(certificate.validTo).getTime() - Date.now()) / DAY) : null;
  const expired = daysLeft !== null && daysLeft < 0;
  const otherCompany = !!certificate?.document && onlyDigits(clinicCnpj).length === 14
    && certificate.document !== onlyDigits(clinicCnpj);
  const showForm = status?.ok && keyConfigured && (!certificate || replacing);

  function resetForm() {
    setFile(null);
    setPassword("");
    setAuthorized(false);
    setError(null);
    setReplacing(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) { setError("Escolha o arquivo .pfx do certificado."); return; }
    if (file.size > 100_000) { setError("O arquivo é grande demais para um certificado A1."); return; }
    if (!password) { setError("Informe a senha do certificado."); return; }
    if (!authorized) { setError("Marque a autorização para continuar."); return; }
    setBusy("save");
    setError(null);
    try {
      const res = await saveCertificate({ data: { pfxBase64: await fileToBase64(file), password, authorized: true } });
      if (!res.ok) { setError(res.message); return; }
      toast.success("Certificado cadastrado", {
        description: "Gere de novo os links de assinatura pendentes. Em aditivos já anexados, use \"Gerar o PDF novamente\".",
      });
      resetForm();
      await load();
    } catch {
      setError("Não foi possível enviar o certificado. Tente novamente.");
    } finally {
      setBusy(null);
    }
  }

  async function downloadTest() {
    setBusy("test");
    try {
      const res = await testCertificate();
      if (!res.ok) { toast.error(res.message); return; }
      const bytes = Uint8Array.from(atob(res.pdfBase64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = res.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      toast.error("Não foi possível gerar o PDF de teste.");
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    const ok = await ask({
      title: "Remover o certificado digital?",
      description: "O arquivo e a senha são apagados. Os próximos contratos e aditivos sairão sem a assinatura digital da empresa; os arquivos já assinados continuam como estão.",
      confirmLabel: "Remover",
      destructive: true,
    });
    if (!ok) return;
    setBusy("remove");
    try {
      const res = await removeCertificate();
      if (!res.ok) { toast.error(res.message); return; }
      toast.success("Certificado removido");
      resetForm();
      await load();
    } catch {
      toast.error("Não foi possível remover agora.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="space-y-3 border-t pt-4" aria-labelledby="certificado-titulo">
      <div className="space-y-1">
        <h3 id="certificado-titulo" className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck className="h-4 w-4 text-primary-ink" aria-hidden="true" />
          Certificado digital da empresa (A1, .pfx)
        </h3>
        <p className="text-sm text-muted-foreground">
          Com o certificado cadastrado, a empresa assina os contratos ativos e os aditivos gerados pelo sistema: no
          download, no anexo e no link do celular. O PDF recebe a assinatura digital e o selo no campo do sublocador.
        </p>
      </div>

      {status === null && <p className="text-sm text-muted-foreground">Consultando…</p>}

      {status && !status.ok && (
        <div className="space-y-2 rounded-md border border-dashed p-4 text-sm">
          <p role="alert">{status.message}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setStatus(null); void load(); }}>
            Tentar de novo
          </Button>
        </div>
      )}

      {status?.ok && !keyConfigured && (
        <p role="alert" className="rounded-md border border-dashed p-4 text-sm">
          O servidor ainda não está pronto para guardar o certificado: falta o segredo CERT_ENCRYPTION_KEY.
        </p>
      )}

      {certificate && (
        <div className="space-y-3 rounded-md border bg-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium">{certificate.holder}</p>
            {expired ? (
              <Badge variant="destructive">Vencido</Badge>
            ) : daysLeft !== null && daysLeft <= WARN_DAYS ? (
              <Badge variant="warning">Vence em {daysLeft} {daysLeft === 1 ? "dia" : "dias"}</Badge>
            ) : (
              <Badge variant="success">Ativo</Badge>
            )}
          </div>
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <div><dt className="inline text-muted-foreground">CNPJ/CPF: </dt><dd className="inline">{formatDocument(certificate.document)}</dd></div>
            <div><dt className="inline text-muted-foreground">Válido até: </dt><dd className="inline">{formatDay(certificate.validTo)}</dd></div>
            <div><dt className="inline text-muted-foreground">Emissor: </dt><dd className="inline">{certificate.issuer}</dd></div>
            <div><dt className="inline text-muted-foreground">Cadastrado em: </dt><dd className="inline">{formatDay(certificate.authorizedAt)}</dd></div>
          </dl>
          {expired && (
            <p role="alert" className="text-sm text-destructive">
              Até você enviar um certificado válido ou remover este, as assinaturas pelo celular ficam paradas e os
              downloads pedem confirmação para sair sem assinatura.
            </p>
          )}
          {otherCompany && (
            <p role="alert" className="text-sm text-destructive">
              O CNPJ do certificado é diferente do CNPJ cadastrado em Dados da clínica. Confira antes de usar.
            </p>
          )}
          {!certificate.icpBrasil && (
            <p role="alert" className="text-sm text-destructive">
              Este certificado não se identifica como ICP-Brasil. Confira com a certificadora.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy !== null || expired} onClick={() => void downloadTest()}>
              <FileDown className="mr-2 h-4 w-4" /> {busy === "test" ? "Gerando…" : "Baixar PDF de teste"}
            </Button>
            {!replacing && (
              <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => setReplacing(true)}>
                Substituir
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void remove()}>
              <Trash2 className="mr-2 h-4 w-4" /> Remover
            </Button>
          </div>
        </div>
      )}

      {showForm && (
        <form onSubmit={submit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cert-file">Arquivo do certificado</Label>
              <Input
                id="cert-file" ref={fileInput} type="file" accept=".pfx,.p12,application/x-pkcs12"
                disabled={busy !== null} onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cert-password">Senha do certificado</Label>
              <Input
                id="cert-password" type="password" autoComplete="new-password"
                value={password} disabled={busy !== null} onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>
          <div className="flex items-start gap-3">
            <Checkbox id="cert-authorize" checked={authorized} onCheckedChange={(v) => setAuthorized(v === true)} className="mt-0.5" />
            <Label htmlFor="cert-authorize" className="cursor-pointer text-sm font-normal leading-snug">
              Autorizo o sistema a guardar este certificado e a senha, cifrados, e a assinar em nome da empresa os
              contratos e aditivos gerados pelo sistema e os documentos dos links de assinatura.
            </Label>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy !== null}>
              {busy === "save" ? "Conferindo…" : "Cadastrar certificado"}
            </Button>
            {replacing && (
              <Button type="button" variant="outline" disabled={busy !== null} onClick={resetForm}>Cancelar</Button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
