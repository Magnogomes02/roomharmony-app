import { useEffect, useRef } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Ellipsis, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import type { TableSort } from "@/hooks/useTableSort";
import { cn } from "@/lib/utils";

/**
 * Peças das listas que são tabela no desktop e cartões abaixo de md: a mesma
 * lista de ações alimenta a linha da tabela e o cartão, para que permissão e
 * status sejam decididos em um lugar só.
 */
export interface RowAction {
  key: string;
  label: string;
  /** Texto do botão no cartão, quando o rótulo completo não cabe. */
  shortLabel?: string;
  icon: LucideIcon;
  iconClassName?: string;
  /** Vai para o fim do menu, depois de um separador. */
  destructive?: boolean;
  /** Ação pouco usada: fica só no menu, sem botão na linha da tabela. */
  menuOnly?: boolean;
  onSelect: () => void;
}

const DIALOGS = '[role="dialog"], [role="alertdialog"]';

/**
 * Os diálogos abertos pelo menu são controlados (sem DialogTrigger) e, ao fechar,
 * deixam o foco no <body>. Isto observa o diálogo aberto pela ação e, quando o
 * último fecha, devolve o foco ao botão do menu. Para de observar assim que o
 * usuário vai para outro ponto da tela. Retorna a função que cancela.
 */
function returnFocusAfterDialog(trigger: HTMLElement): () => void {
  let sawDialog = false;
  let timer: number | undefined;
  const observer = new MutationObserver(() => {
    if (document.querySelector(DIALOGS)) {
      sawDialog = true;
      window.clearTimeout(timer);
      return;
    }
    if (!sawDialog) return;
    sawDialog = false;
    // espera o próprio diálogo terminar de soltar o foco
    timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (trigger.isConnected && (!active || active === document.body)) trigger.focus();
    }, 50);
  });
  const onMoveAway = (event: Event) => {
    // enquanto há diálogo aberto, a interação (inclusive listas em portal) é dele
    if (document.querySelector(DIALOGS)) return;
    if (event.target instanceof Node && trigger.contains(event.target)) return;
    stop();
  };
  function stop() {
    observer.disconnect();
    window.clearTimeout(timer);
    document.removeEventListener("pointerdown", onMoveAway, true);
    document.removeEventListener("focusin", onMoveAway, true);
  }
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("pointerdown", onMoveAway, true);
  document.addEventListener("focusin", onMoveAway, true);
  return stop;
}

function ActionsMenu({ actions, subject, compact }: { actions: RowAction[]; subject: string; compact?: boolean }) {
  // A ação roda depois que o menu fecha e devolve o foco ao botão: assim o
  // diálogo aberto por ela não disputa foco e ponteiro com o menu.
  const pending = useRef<(() => void) | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const stopWatching = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWatching.current?.(), []);
  if (actions.length === 0) return null;
  const regular = actions.filter((a) => !a.destructive);
  const destructive = actions.filter((a) => a.destructive);

  const item = (a: RowAction) => (
    <DropdownMenuItem
      key={a.key}
      onSelect={() => { pending.current = a.onSelect; }}
      className={cn(
        "cursor-pointer max-md:min-h-11",
        a.destructive && "text-destructive focus:bg-destructive/10 focus:text-foreground [&_svg]:text-destructive",
      )}
    >
      <a.icon aria-hidden="true" className={a.iconClassName} />
      {a.label}
    </DropdownMenuItem>
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {compact ? (
          <Button ref={triggerRef} size="icon" variant="ghost" title="Mais ações" aria-label={`Mais ações: ${subject}`}>
            <Ellipsis aria-hidden="true" />
          </Button>
        ) : (
          <Button ref={triggerRef} variant="outline" className="shrink-0 gap-1 px-3" aria-label={`Mais ações: ${subject}`}>
            Mais
            <ChevronDown aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        className="min-w-[14rem]"
        onCloseAutoFocus={() => {
          const run = pending.current;
          pending.current = null;
          if (!run) return;
          setTimeout(() => {
            stopWatching.current?.();
            if (triggerRef.current) stopWatching.current = returnFocusAfterDialog(triggerRef.current);
            run();
          }, 0);
        }}
      >
        {regular.map(item)}
        {regular.length > 0 && destructive.length > 0 && <DropdownMenuSeparator />}
        {destructive.map(item)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Ações de uma linha de tabela: ícones para o que é frequente, destrutivas no menu. */
export function TableRowActions({ actions, subject }: { actions: RowAction[]; subject: string }) {
  return (
    <div className="flex justify-end gap-1">
      {actions.filter((a) => !a.destructive && !a.menuOnly).map((a) => (
        <Button
          key={a.key} size="icon" variant="ghost" onClick={a.onSelect}
          title={a.label} aria-label={`${a.label}: ${subject}`}
        >
          <a.icon aria-hidden="true" className={cn("h-4 w-4", a.iconClassName)} />
        </Button>
      ))}
      <ActionsMenu actions={actions.filter((a) => a.destructive || a.menuOnly)} subject={subject} compact />
    </div>
  );
}

/**
 * Ações de um cartão: até duas com texto, escolhidas pela ordem de `preferred`,
 * e o restante no menu "Mais". Ações destrutivas nunca ficam à vista.
 */
export function CardActions({
  actions, preferred, subject,
}: {
  actions: RowAction[];
  preferred: string[];
  subject: string;
}) {
  const visible = preferred
    .map((key) => actions.find((a) => a.key === key && !a.destructive))
    .filter((a): a is RowAction => !!a)
    .slice(0, 2);
  const rest = actions.filter((a) => !visible.includes(a));
  if (actions.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {visible.map((a) => (
        // contorno em todos: o dourado fica para a ação principal da tela, não repetido em cada cartão
        <Button
          key={a.key} variant="outline"
          className="flex-auto px-3" onClick={a.onSelect}
        >
          {a.shortLabel ?? a.label}
        </Button>
      ))}
      <ActionsMenu actions={rest} subject={subject} />
    </div>
  );
}

/** Botão que abre e fecha os filtros abaixo de md; no desktop eles ficam sempre à vista. */
export function FiltersToggle({
  count, open, onToggle, controls,
}: {
  count: number;
  open: boolean;
  onToggle: () => void;
  controls: string;
}) {
  return (
    <Button
      type="button" variant="outline" onClick={onToggle}
      aria-expanded={open} aria-controls={controls}
      className={cn("shrink-0 px-3 md:hidden", open && "bg-accent text-accent-foreground")}
    >
      <SlidersHorizontal aria-hidden="true" />
      Filtros ({count})
    </Button>
  );
}

/** A ordenação das colunas, em forma de seletor, para a lista em cartões. */
export function CardSort<T>({
  sort, options, label,
}: {
  sort: TableSort<T>;
  options: { value: string; label: string }[];
  label: string;
}) {
  const state = sort.state;
  return (
    <div className="flex items-center gap-2">
      <Select
        value={state?.column ?? "padrao"}
        onValueChange={(v) => sort.set(v === "padrao" ? null : { column: v, direction: state?.direction ?? "asc" })}
      >
        <SelectTrigger className="w-[10.5rem]" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="padrao">Ordem padrão</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {state && (
        <Button
          type="button" variant="outline" size="icon"
          onClick={() => sort.set({ column: state.column, direction: state.direction === "asc" ? "desc" : "asc" })}
          aria-label={state.direction === "asc" ? "Ordem crescente; inverter" : "Ordem decrescente; inverter"}
          title={state.direction === "asc" ? "Crescente" : "Decrescente"}
        >
          {state.direction === "asc" ? <ArrowUp aria-hidden="true" /> : <ArrowDown aria-hidden="true" />}
        </Button>
      )}
    </div>
  );
}
