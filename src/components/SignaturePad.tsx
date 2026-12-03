import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import type { SignatureImage } from "@/lib/contractPdf";

export interface SignaturePadHandle {
  clear: () => void;
  /** PNG com fundo transparente, recortado nos traços; null se não houver assinatura. */
  toImage: () => SignatureImage | null;
}

interface Props {
  /** Avisa quando passa a existir (ou deixa de existir) uma assinatura válida. */
  onChange?: (hasSignature: boolean) => void;
  height?: number;
  className?: string;
}

type Point = { x: number; y: number };

const INK = "#1f1f1f";
const LINE = 2.4;

function drawStroke(ctx: CanvasRenderingContext2D, stroke: Point[], scale: number, dx: number, dy: number) {
  if (stroke.length === 0) return;
  ctx.beginPath();
  const p0 = stroke[0];
  ctx.moveTo((p0.x - dx) * scale, (p0.y - dy) * scale);
  if (stroke.length === 1) {
    ctx.lineTo((p0.x - dx) * scale + 0.01, (p0.y - dy) * scale + 0.01);
  }
  for (let i = 1; i < stroke.length - 1; i++) {
    const mx = (stroke[i].x + stroke[i + 1].x) / 2;
    const my = (stroke[i].y + stroke[i + 1].y) / 2;
    ctx.quadraticCurveTo((stroke[i].x - dx) * scale, (stroke[i].y - dy) * scale, (mx - dx) * scale, (my - dy) * scale);
  }
  const last = stroke[stroke.length - 1];
  ctx.lineTo((last.x - dx) * scale, (last.y - dy) * scale);
  ctx.stroke();
}

/** Quadro para assinar com o dedo (ou mouse/caneta). Os traços ficam guardados e são redesenhados ao redimensionar. */
export const SignaturePad = forwardRef<SignaturePadHandle, Props>(function SignaturePad(
  { onChange, height = 200, className },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokes = useRef<Point[][]>([]);
  const drawing = useRef(false);
  const lastHas = useRef(false);

  const hasSignature = useCallback(() => {
    const pts = strokes.current.flat();
    if (pts.length < 8) return false;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return Math.max(...xs) - Math.min(...xs) > 24 || Math.max(...ys) - Math.min(...ys) > 24;
  }, []);

  const notify = useCallback(() => {
    const has = hasSignature();
    if (has !== lastHas.current) {
      lastHas.current = has;
      onChange?.(has);
    }
  }, [hasSignature, onChange]);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = INK;
    ctx.lineWidth = LINE * dpr;
    for (const s of strokes.current) drawStroke(ctx, s, dpr, 0, 0);
  }, []);

  useEffect(() => {
    redraw();
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => redraw());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [redraw]);

  function pointFrom(e: React.PointerEvent<HTMLCanvasElement>): Point {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    strokes.current.push([pointFrom(e)]);
    redraw();
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    e.preventDefault();
    const stroke = strokes.current[strokes.current.length - 1];
    if (!stroke) return;
    stroke.push(pointFrom(e));
    // desenha só o trecho novo, sem refazer o quadro inteiro
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx && stroke.length >= 2) {
      const dpr = window.devicePixelRatio || 1;
      const a = stroke[stroke.length - 2];
      const b = stroke[stroke.length - 1];
      ctx.beginPath();
      ctx.moveTo(a.x * dpr, a.y * dpr);
      ctx.lineTo(b.x * dpr, b.y * dpr);
      ctx.stroke();
    }
  }

  function endStroke() {
    if (!drawing.current) return;
    drawing.current = false;
    redraw();
    notify();
  }

  useImperativeHandle(ref, () => ({
    clear() {
      strokes.current = [];
      redraw();
      notify();
    },
    toImage() {
      if (!hasSignature()) return null;
      const pts = strokes.current.flat();
      const pad = 8;
      const minX = Math.min(...pts.map((p) => p.x)) - pad;
      const minY = Math.min(...pts.map((p) => p.y)) - pad;
      const maxX = Math.max(...pts.map((p) => p.x)) + pad;
      const maxY = Math.max(...pts.map((p) => p.y)) + pad;
      const scale = 2;
      const w = Math.max(1, Math.round((maxX - minX) * scale));
      const h = Math.max(1, Math.round((maxY - minY) * scale));
      const out = document.createElement("canvas");
      out.width = w;
      out.height = h;
      const ctx = out.getContext("2d");
      if (!ctx) return null;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = INK;
      ctx.lineWidth = LINE * scale;
      for (const s of strokes.current) drawStroke(ctx, s, scale, minX, minY);
      return { data: out.toDataURL("image/png"), w, h };
    },
  }), [hasSignature, notify, redraw]);

  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label="Quadro para assinar com o dedo"
      className={className}
      style={{ width: "100%", height, touchAction: "none", display: "block" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endStroke}
      onPointerCancel={endStroke}
      onPointerLeave={endStroke}
    />
  );
});
