import { useId } from "react";
import { CalendarDays } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDateOnlyBR, isDateOnly, toDateOnlyString } from "@/lib/dateOnly";

/** Data escolhida à mão (YYYY-MM-DD); null = data padrão do sistema; "" = campo ainda vazio. */
export type DocumentDate = string | null;

export function isDocumentDateValid(value: DocumentDate): boolean {
  return value === null || (isDateOnly(value) && value >= "2000-01-01" && value <= "2100-12-31");
}

interface Props {
  value: DocumentDate;
  onChange: (value: DocumentDate) => void;
  /** Como o sistema define a data quando ninguém escolhe outra. */
  defaultHint: string;
  /** Data padrão à mostra; sem ela, aparece só a explicação (o dia ainda não é conhecido). */
  defaultDate?: string;
  /** Onde a escolha vale, por exemplo "este PDF". */
  scope: string;
  disabled?: boolean;
}

/** Mostra a data padrão do documento e permite trocá-la por outra. */
export function DocumentDateField({ value, onChange, defaultHint, defaultDate, scope, disabled }: Props) {
  const id = useId();
  const today = toDateOnlyString(new Date());

  if (value === null) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
        <p>
          Data do documento:{" "}
          {defaultDate ? (
            <>
              <strong>{formatDateOnlyBR(defaultDate)}</strong>{" "}
              <span className="text-muted-foreground">({defaultHint})</span>
            </>
          ) : (
            <strong>{defaultHint}</strong>
          )}
        </p>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => onChange(defaultDate ?? today)}>
          <CalendarDays className="mr-2 h-4 w-4" aria-hidden="true" /> Alterar data
        </Button>
      </div>
    );
  }

  const valid = isDocumentDateValid(value);
  return (
    <div className="space-y-2 rounded-lg border p-3 text-sm">
      <Label htmlFor={id}>Data do documento</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id} type="date" className="w-44" autoFocus min="2000-01-01" max="2100-12-31"
          value={value} disabled={disabled} aria-invalid={!valid} aria-describedby={`${id}-ajuda`}
          onChange={(e) => onChange(e.target.value)}
        />
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => onChange(null)}>
          Voltar à data padrão
        </Button>
      </div>
      <p id={`${id}-ajuda`} className={valid ? "text-xs text-muted-foreground" : "text-xs text-destructive"} aria-live="polite">
        {valid
          ? `Vale só para ${scope}. O selo da assinatura digital continua com o dia e a hora reais.`
          : "Informe uma data válida ou volte à data padrão."}
      </p>
    </div>
  );
}
