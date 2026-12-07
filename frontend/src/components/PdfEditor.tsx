import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as pdfjsLib from "pdfjs-dist";
import {
    Hand,
    PenLine,
    Highlighter,
    Undo2,
    Redo2,
    Trash2,
    Download,
    FileText,
    ZoomIn,
    ZoomOut,
    Type,
    Eraser,
    Slash,
} from "lucide-react";
import { t } from "../i18n";

import pdfjsWorker from "pdfjs-dist/build/pdf.worker.mjs?url";
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

// StandardFonts.Helvetica only supports WinAnsi encoding, which is missing
// the caron/háček letters used in Czech (č, ř, š, ž, ě, ď, ť, ň), so text
// boxes containing them threw on save. Embed a Unicode TTF via fontkit instead.
import unicodeFontUrl from "dejavu-fonts-ttf/ttf/DejaVuSans.ttf?url";
let unicodeFontBytesPromise: Promise<ArrayBuffer> | null = null;
// Show text boxes in the same font the PDF gets, so on-screen line breaks match the exported ones
if (typeof document !== "undefined" && "FontFace" in window) {
    new FontFace("DejaVuBox", `url(${unicodeFontUrl})`)
        .load()
        .then((f) => document.fonts.add(f))
        .catch(() => {});
}
async function embedUnicodeFont(doc: PDFDocument) {
    doc.registerFontkit(fontkit);
    if (!unicodeFontBytesPromise) {
        unicodeFontBytesPromise = fetch(unicodeFontUrl).then((r) => r.arrayBuffer());
    }
    return doc.embedFont(await unicodeFontBytesPromise, { subset: true });
}

const COLOR_PRESETS = [
    "#e03131",
    "#e8590c",
    "#f08c00",
    "#2f9e44",
    "#099268",
    "#0c8599",
    "#1971c2",
    "#6741d9",
    "#9c36b5",
    "#c2255c",
    "#f4511e",
    "#ffd60a",
];

// ─── types ────────────────────────────────────────────────────────────────────

interface AnnotationPayload {
    page: number;
    width: number;
    height: number;
    d: string;
    color: string;
    strokeWidth: number;
    opacity: number;
}

interface TextBox {
    id: string;
    page: number;
    x: number;
    y: number;
    w: number;
    h: number;
    text: string;
    fontSize: number;
    color: string;
    pageWidth: number;
    pageHeight: number;
}

interface Point {
    x: number;
    y: number;
}

type ToolType = "pen" | "highlighter" | "text" | "eraser" | null;
// Undo log entry: which stack(s) one user action changed ("at" = clear all, both at once)
type Op = "a" | "t" | "at";

const toPathD = (pts: Point[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ");

// Colors always come from presets or <input type="color">, so they are #rrggbb
const hexToRgb = (hex: string) =>
    rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255);

// Distance from point (px,py) to segment (ax,ay)-(bx,by)
function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
    const dx = bx - ax,
        dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
type HandlePos = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

interface DragState {
    id: string;
    handle?: HandlePos; // none = move
    startMouseX: number;
    startMouseY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
    k: number; // box units (PDF points) per on-screen page pixel
}

// ─── constants ────────────────────────────────────────────────────────────────

const HS = 9; // handle size px
const MIN_W = 60;
const MIN_H = 30;

const HANDLE_DEFS: { pos: HandlePos; xRatio: number; yRatio: number; cursor: string }[] = [
    { pos: "nw", xRatio: 0, yRatio: 0, cursor: "nw-resize" },
    { pos: "n", xRatio: 0.5, yRatio: 0, cursor: "n-resize" },
    { pos: "ne", xRatio: 1, yRatio: 0, cursor: "ne-resize" },
    { pos: "e", xRatio: 1, yRatio: 0.5, cursor: "e-resize" },
    { pos: "se", xRatio: 1, yRatio: 1, cursor: "se-resize" },
    { pos: "s", xRatio: 0.5, yRatio: 1, cursor: "s-resize" },
    { pos: "sw", xRatio: 0, yRatio: 1, cursor: "sw-resize" },
    { pos: "w", xRatio: 0, yRatio: 0.5, cursor: "w-resize" },
];

function uid() {
    return Math.random().toString(36).slice(2, 10);
}

// ─── PdfPage ──────────────────────────────────────────────────────────────────

interface PageProps {
    pageNum: number;
    pdfDocument: pdfjsLib.PDFDocumentProxy;
    targetWidth: number;
    isDrawMode: boolean;
    isTextMode: boolean;
    annotations: AnnotationPayload[];
    textBoxes: TextBox[];
    isDrawing: boolean;
    activePage: number | null;
    currentPathD: string;
    currentColor: string;
    currentStrokeWidth: number;
    currentTool: ToolType;
    selectedId: string | null;
    editingId: string | null;
    onDimensionsUpdate: (p: number, w: number, h: number, nw: number, nh: number) => void;
    // text box callbacks
    onDragStart: (e: React.PointerEvent<HTMLDivElement>, id: string, handle?: HandlePos) => void;
    onBoxClick: (e: React.MouseEvent, id: string) => void;
    onTextChange: (id: string, text: string, needed?: { w: number; h: number }) => void;
    onBoxDelete: (id: string) => void;
    // draw callbacks
    onSvgPointerDown: (e: React.PointerEvent<SVGSVGElement>, page: number) => void;
    onSvgPointerMove: (e: React.PointerEvent<SVGSVGElement>, page: number) => void;
    onSvgPointerUp: (e: React.PointerEvent<SVGSVGElement>, page: number) => void;
}

function PdfPage({
    pageNum,
    pdfDocument,
    targetWidth,
    isDrawMode,
    isTextMode,
    annotations,
    textBoxes,
    isDrawing,
    activePage,
    currentPathD,
    currentColor,
    currentStrokeWidth,
    currentTool,
    selectedId,
    editingId,
    onDimensionsUpdate,
    onDragStart,
    onBoxClick,
    onTextChange,
    onBoxDelete,
    onSvgPointerDown,
    onSvgPointerMove,
    onSvgPointerUp,
}: PageProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [dim, setDim] = useState({ width: 600, height: 800 });

    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const page = await pdfDocument.getPage(pageNum);
                const base = page.getViewport({ scale: 1 });
                const dpr = window.devicePixelRatio || 1;
                const logicalScale = Math.min(3, Math.max(0.2, targetWidth / base.width));
                const vp = page.getViewport({ scale: logicalScale * dpr });
                if (!alive) return;
                const logicalWidth = vp.width / dpr;
                const logicalHeight = vp.height / dpr;
                setDim({ width: Math.round(logicalWidth), height: Math.round(logicalHeight) });
                onDimensionsUpdate(pageNum, Math.round(logicalWidth), Math.round(logicalHeight), base.width, base.height);
                const canvas = canvasRef.current;
                if (canvas) {
                    canvas.width = vp.width;
                    canvas.height = vp.height;
                    canvas.style.width = Math.round(logicalWidth) + "px";
                    canvas.style.height = Math.round(logicalHeight) + "px";
                    await page.render({ canvas, viewport: vp }).promise;
                }
            } catch (err) {
                console.error(`Page ${pageNum}:`, err);
            }
        })();
        return () => {
            alive = false;
        };
    }, [pdfDocument, pageNum, targetWidth]);

    const pageTBs = textBoxes.filter((tb) => tb.page === pageNum);

    // Wrapped text or new lines can overflow the box; grow its height to fit (never shrinks, so no loop)
    const editTaRef = useRef<HTMLTextAreaElement>(null);
    useLayoutEffect(() => {
        const el = editTaRef.current;
        const tb = pageTBs.find((b) => b.id === editingId);
        if (!el || !tb) return;
        if (el.scrollHeight > el.clientHeight + 1) {
            onTextChange(tb.id, tb.text, { w: 0, h: (el.scrollHeight + 3) / (dim.height / tb.pageHeight) });
        }
    });

    return (
        <div className="sheet" style={{ width: dim.width, height: dim.height }}>
            <div className="sheet-label">{t("page.label", { pageNum })}</div>
            <canvas ref={canvasRef} className="sheet-canvas" />

            {/* SVG for pen / highlight drawing — sits BELOW text boxes */}
            <svg
                className="sheet-overlay"
                style={{
                    pointerEvents: isDrawMode ? "auto" : "none",
                    cursor: isDrawMode ? "crosshair" : "default",
                    zIndex: 1,
                }}
                viewBox={`0 0 ${dim.width} ${dim.height}`}
                onPointerDown={(e) => onSvgPointerDown(e, pageNum)}
                onPointerMove={(e) => onSvgPointerMove(e, pageNum)}
                onPointerUp={(e) => onSvgPointerUp(e, pageNum)}>
                {annotations
                    .filter((a) => a.page === pageNum)
                    .map((a, i) => {
                        const sx = dim.width / a.width;
                        const sy = dim.height / a.height;
                        return (
                            <g key={i} transform={`scale(${sx}, ${sy})`}>
                                <path
                                    d={a.d}
                                    stroke={a.color}
                                    strokeWidth={a.strokeWidth}
                                    strokeOpacity={a.opacity}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    fill="none"
                                />
                            </g>
                        );
                    })}
                {isDrawing && activePage === pageNum && currentPathD && (
                    <path
                        d={currentPathD}
                        stroke={currentColor}
                        strokeWidth={currentStrokeWidth}
                        strokeOpacity={currentTool === "highlighter" ? 0.4 : 1}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        fill="none"
                    />
                )}
            </svg>

            {/* Text boxes — always on top, each manages its own pointer events */}
            {pageTBs.map((tb) => {
                const isSel = selectedId === tb.id;
                const isEd = editingId === tb.id;
                const sx = dim.width / tb.pageWidth;
                const sy = dim.height / tb.pageHeight;
                // Width available up to the page's right edge; text only wraps once the box has reached it
                const maxWpx = dim.width - tb.x * sx - 2;
                const wrapAtEdge = tb.w * sx >= maxWpx - 1;

                return (
                    <div
                        key={tb.id}
                        className={`tb${isSel ? " tb-selected" : ""}`}
                        style={{
                            left: tb.x * sx,
                            top: tb.y * sy,
                            width: tb.w * sx,
                            height: tb.h * sy,
                            fontSize: tb.fontSize * Math.min(sx, sy),
                            color: tb.color,
                            cursor:
                                isEd ? "text"
                                : isSel ? "grab"
                                : isTextMode ? "pointer"
                                : "default",
                            zIndex: 4,
                            pointerEvents: isTextMode ? "auto" : "none",
                        }}
                        onPointerDown={(e) => {
                            if (!isTextMode) return;
                            e.stopPropagation();
                            onDragStart(e, tb.id);
                        }}
                        onClick={(e) => {
                            if (!isTextMode) return;
                            e.stopPropagation();
                            onBoxClick(e, tb.id);
                        }}>
                        {/* Move grip + delete — above the box while selected, so typing never conflicts with dragging */}
                        {isSel && (
                            <div
                                className="tb-bar"
                                onPointerDown={(e) => {
                                    e.stopPropagation();
                                    onDragStart(e, tb.id);
                                }}>
                                <span className="tb-grip">⠿</span>
                                <button
                                    type="button"
                                    className="tb-del"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onBoxDelete(tb.id);
                                    }}>
                                    ×
                                </button>
                            </div>
                        )}
                        {/* Resize handles while selected (also while typing) */}
                        {isSel &&
                            HANDLE_DEFS.map(({ pos, xRatio, yRatio, cursor }) => (
                                <div
                                    key={pos}
                                    className="tb-handle"
                                    style={{
                                        left: tb.w * sx * xRatio - HS / 2,
                                        top: tb.h * sy * yRatio - HS / 2,
                                        width: HS,
                                        height: HS,
                                        cursor,
                                    }}
                                    onPointerDown={(e) => {
                                        e.stopPropagation();
                                        onDragStart(e, tb.id, pos);
                                    }}
                                />
                            ))}

                        {/* Text content or textarea */}
                        {isEd ?
                            <textarea
                                className="tb-textarea"
                                autoFocus
                                ref={editTaRef}
                                value={tb.text}
                                style={{
                                    fontSize: tb.fontSize * Math.min(sx, sy),
                                    color: tb.color,
                                    whiteSpace: wrapAtEdge ? "pre-wrap" : "pre",
                                }}
                                onChange={(e) => {
                                    // Grow wider with the text until the page's right edge; only there does it
                                    // wrap onto a new line (height growth happens in the layout effect)
                                    const el = e.currentTarget;
                                    const prevWS = el.style.whiteSpace;
                                    el.style.whiteSpace = "pre";
                                    el.style.width = "0px";
                                    const natural = el.scrollWidth + 6;
                                    el.style.whiteSpace = prevWS;
                                    el.style.width = "";
                                    onTextChange(tb.id, el.value, { w: Math.min(natural, maxWpx) / sx, h: 0 });
                                }}
                                onFocus={(e) => e.currentTarget.setSelectionRange(tb.text.length, tb.text.length)}
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => e.stopPropagation()}
                            />
                        :   <div className="tb-display" style={{ whiteSpace: wrapAtEdge ? "pre-wrap" : "pre" }}>
                                {tb.text ? tb.text : <span className="tb-placeholder">{t("textbox.placeholder")}</span>}
                            </div>
                        }
                    </div>
                );
            })}

            {/* Transparent click-catcher for text tool to place new boxes on blank areas */}
            {isTextMode && (
                <div
                    className="sheet-text-catcher"
                    style={{ zIndex: 3 }}
                    onPointerDown={(e) => onSvgPointerDown(e as unknown as React.PointerEvent<SVGSVGElement>, pageNum)}
                />
            )}
        </div>
    );
}

// ─── PdfEditor ────────────────────────────────────────────────────────────────

export default function PdfEditor() {
    const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
    const [pdfDocument, setPdfDocument] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
    const [fileName, setFileName] = useState(t("filename.default"));
    // Inline mode = a host app injected the PDF and takes it back via postMessage
    const [inline, setInline] = useState(false);
    const [numPages, setNumPages] = useState(0);

    const [tool, setTool] = useState<ToolType>(null);
    const [color, setColor] = useState("#f4511e");
    const [strokeWidth, setStrokeWidth] = useState(3);
    const [textFontSize, setTextFontSize] = useState(16);
    const [textColor, setTextColor] = useState("#16171c");

    // Annotation undo stack
    const [history, setHistory] = useState<AnnotationPayload[][]>([[]]);
    const [hIdx, setHIdx] = useState(0);
    const annotations = history[hIdx];

    // TextBox undo stack. Boxes are stored in PDF points (pageWidth/pageHeight = native page size)
    const [tbHistory, setTbHistory] = useState<TextBox[][]>([[]]);
    const [tbIdx, setTbIdx] = useState(0);
    const textBoxes = tbHistory[tbIdx];
    const committedTbRef = useRef(textBoxes);
    committedTbRef.current = textBoxes;

    // One chronological log so undo/redo step back through edits in the order they happened, across both stacks.
    const [ops, setOps] = useState<{ log: Op[]; idx: number }>({ log: [], idx: 0 });
    const pushOp = useCallback((op: Op) => setOps((o) => ({ log: [...o.log.slice(0, o.idx), op], idx: o.idx + 1 })), []);

    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);

    // Active drag (move or resize)
    const dragRef = useRef<DragState | null>(null);
    // "Live" boxes: edits while typing/dragging land here and are committed to history once finished
    const liveTbRef = useRef<TextBox[]>([]);
    const [, forceRender] = useState(0);

    // Draw state
    const [currentPoints, setCurrentPoints] = useState<Point[]>([]);
    const [isDrawing, setIsDrawing] = useState(false);
    const [activePage, setActivePage] = useState<number | null>(null);
    // Refs for draw handlers — avoids stale-closure bugs when pointerDown and
    // pointerUp fire in the same synchronous React batch (a quick click with no drag).
    const isDrawingRef = useRef(false);
    const activePageRef = useRef<number | null>(null);
    const currentPointsRef = useRef<Point[]>([]);
    // Every point of the current stroke; currentPointsRef holds what is shown (a 2-point line while straight)
    const freePointsRef = useRef<Point[]>([]);
    // Toggle for touch devices; on desktop holding Shift does the same per stroke
    const [lineMode, setLineMode] = useState(false);
    const [statusMessage, setStatusMessage] = useState("");

    useEffect(() => {
        if (!statusMessage) return;
        const id = setTimeout(() => setStatusMessage(""), 4000);
        return () => clearTimeout(id);
    }, [statusMessage]);

    const [isTouchDevice, setIsTouchDevice] = useState(false);
    const viewportRef = useRef<HTMLDivElement>(null);
    const pagesWrapRef = useRef<HTMLDivElement>(null);
    const [containerWidth, setContainerWidth] = useState(0);
    const [zoomFactor, setZoomFactor] = useState(1); // 1 = fit to width
    const zoomFactorRef = useRef(1);
    const pageDimRef = useRef<
        Record<number, { width: number; height: number; nativeWidth: number; nativeHeight: number }>
    >({});

    const isDrawMode = tool === "pen" || tool === "highlighter";
    const isTextMode = tool === "text";
    const isEraser = tool === "eraser";
    const erasingRef = useRef(false);
    const canUndo = ops.idx > 0 || editingId !== null;
    const canRedo = ops.idx < ops.log.length;

    // Keep liveTbRef in sync with committed textBoxes
    useEffect(() => {
        liveTbRef.current = textBoxes;
    }, [textBoxes]);

    // ── resize observer ───────────────────────────────────────────────
    useEffect(() => {
        const el = viewportRef.current;
        if (!el) return;
        const ro = new ResizeObserver((entries) => {
            for (const e of entries) setContainerWidth(e.contentRect.width);
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    useEffect(() => {
        const mq = window.matchMedia("(pointer: coarse)");
        const upd = () => setIsTouchDevice(mq.matches);
        upd();
        mq.addEventListener("change", upd);
        return () => mq.removeEventListener("change", upd);
    }, []);

    // ── zoom ──────────────────────────────────────────────────────────
    // Pages always render at fit-to-width; zoom is a CSS transform on top of that
    const targetWidth = Math.round(Math.max(240, containerWidth));
    const fitScale = () => {
        const f = pageDimRef.current[1];
        return f?.nativeWidth ? f.width / f.nativeWidth : 1;
    };
    const getEffectiveZoom = () => zoomFactorRef.current * fitScale();

    const applyZoom = (z: number) => {
        const clamped = Math.min(6, Math.max(0.2, z));
        zoomFactorRef.current = clamped;
        setZoomFactor(clamped);
    };
    const zoomBy = (delta: number) => applyZoom((getEffectiveZoom() + delta) / fitScale());
    const toggleFit = () => applyZoom(zoomFactorRef.current === 1 ? 1 / fitScale() : 1);

    // Sync CSS transform whenever pagesWrapRef is mounted or zoomFactor changes
    useEffect(() => {
        if (pagesWrapRef.current) {
            pagesWrapRef.current.style.transformOrigin = "0 0";
            pagesWrapRef.current.style.transform = `scale(${zoomFactorRef.current})`;
        }
    }, [zoomFactor]);

    // ── pinch zoom (mobile) ────────────────────────────────────────────
    const pinchRef = useRef<{ startDist: number; startZoom: number } | null>(null);
    const pendingZoomRef = useRef<number | null>(null);
    const touchDist = (e: React.TouchEvent) =>
        Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);

    const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
        if (e.touches.length === 2) pinchRef.current = { startDist: touchDist(e), startZoom: zoomFactorRef.current };
    };

    const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
        if (e.touches.length !== 2 || !pinchRef.current) {
            if (e.touches.length !== 2) pinchRef.current = null;
            return;
        }
        const ratio = touchDist(e) / pinchRef.current.startDist;
        const newZoom = Math.min(6, Math.max(0.2, pinchRef.current.startZoom * ratio));
        if (pagesWrapRef.current) pagesWrapRef.current.style.transform = `scale(${newZoom})`;
        pendingZoomRef.current = newZoom;
    };

    const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
        if (e.touches.length === 0) {
            pinchRef.current = null;
            if (pendingZoomRef.current !== null) {
                applyZoom(pendingZoomRef.current);
                pendingZoomRef.current = null;
            }
        }
    };

    // ── initial load ──────────────────────────────────────────────────
    useEffect(() => {
        const win = window as any;
        const loadPdf = (bytesPromise: Promise<Uint8Array>, name: string) => {
            setFileName(name);
            setStatusMessage(t("status.loading"));
            bytesPromise
                .then(async (bytes) => {
                    // pdf.js transfers (detaches) the buffer it gets, so hand it a copy
                    const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
                    setPdfBytes(bytes);
                    setPdfDocument(pdf);
                    setNumPages(pdf.numPages);
                    setHistory([[]]);
                    setHIdx(0);
                    setTbHistory([[]]);
                    setTbIdx(0);
                    setOps({ log: [], idx: 0 });
                    zoomFactorRef.current = 1;
                    setZoomFactor(1);
                    setStatusMessage(t("status.loaded"));
                })
                .catch(() => setStatusMessage(t("status.loadFailed")));
        };

        const tryInline = () => {
            const data = win.__INLINE_PDF_DATA__ as string | undefined;
            if (!data) return false;
            setInline(true);
            loadPdf(
                Promise.resolve().then(() => Uint8Array.from(atob(data), (c) => c.charCodeAt(0))),
                win.__INLINE_FILE_NAME__ || t("filename.default"),
            );
            return true;
        };

        if (tryInline()) return;

        // Watch for inline data injected later (mobile app injects after onLoad)
        let _data: string | undefined;
        Object.defineProperty(win, "__INLINE_PDF_DATA__", {
            get: () => _data,
            set: (val) => {
                _data = val;
                if (val) tryInline();
            },
            configurable: true,
        });

        const pdfUrl = new URLSearchParams(window.location.search).get("pdfUrl");
        if (!pdfUrl) return;
        loadPdf(
            fetch(pdfUrl)
                .then((r) => {
                    if (!r.ok) throw new Error();
                    return r.arrayBuffer();
                })
                .then((buf) => new Uint8Array(buf)),
            pdfUrl.split("/").pop() || t("filename.default"),
        );
    }, []);

    // ── commit helpers ────────────────────────────────────────────────
    // Use refs so callbacks never capture stale index values
    const hIdxRef = useRef(0);
    const tbIdxRef = useRef(0);
    useEffect(() => {
        hIdxRef.current = hIdx;
    }, [hIdx]);
    useEffect(() => {
        tbIdxRef.current = tbIdx;
    }, [tbIdx]);

    // Also keep a ref to current annotations so pointerUp never reads stale closure
    const annotationsRef = useRef<AnnotationPayload[]>([]);
    useEffect(() => {
        annotationsRef.current = annotations;
    }, [annotations]);

    // log=false lets a caller record one undo step for several commits (clear all)
    const commitAnnotations = useCallback(
        (next: AnnotationPayload[], log = true) => {
            const idx = hIdxRef.current;
            setHistory((prev) => [...prev.slice(0, idx + 1), next]);
            hIdxRef.current = idx + 1;
            setHIdx(idx + 1);
            if (log) pushOp("a");
            return true;
        },
        [pushOp],
    );

    // Returns false (and records nothing) when `next` holds exactly the committed boxes
    const commitTextBoxes = useCallback(
        (next: TextBox[], log = true) => {
            liveTbRef.current = next;
            const cur = committedTbRef.current;
            if (next.length === cur.length && next.every((b, i) => b === cur[i])) return false;
            const idx = tbIdxRef.current;
            setTbHistory((prev) => [...prev.slice(0, idx + 1), next]);
            tbIdxRef.current = idx + 1;
            setTbIdx(idx + 1);
            committedTbRef.current = next;
            if (log) pushOp("t");
            return true;
        },
        [pushOp],
    );

    // Commit the live boxes, dropping blank ones (except keepId) so stray empty boxes don't pile up
    const finishEditing = useCallback(
        (keepId?: string) => {
            commitTextBoxes(liveTbRef.current.filter((tb) => tb.text.trim() || tb.id === keepId));
        },
        [commitTextBoxes],
    );

    const stopEditing = useCallback(() => {
        finishEditing();
        setSelectedId(null);
        setEditingId(null);
    }, [finishEditing]);

    // ── undo / redo ───────────────────────────────────────────────────
    const undo = useCallback(() => {
        if (editingId) {
            // Undo while typing throws away the uncommitted typing first
            const dirty = liveTbRef.current !== committedTbRef.current;
            liveTbRef.current = committedTbRef.current;
            setSelectedId(null);
            setEditingId(null);
            if (dirty) return;
        }
        if (ops.idx === 0) return;
        const op = ops.log[ops.idx - 1];
        if (op.includes("a")) setHIdx((i) => i - 1);
        if (op.includes("t")) setTbIdx((i) => i - 1);
        setOps({ ...ops, idx: ops.idx - 1 });
    }, [ops, editingId]);

    const redo = useCallback(() => {
        if (editingId) {
            setSelectedId(null);
            setEditingId(null);
            // Committing the typing is a new edit, which ends the redo branch
            if (commitTextBoxes(liveTbRef.current.filter((tb) => tb.text.trim()))) return;
        }
        if (ops.idx >= ops.log.length) return;
        const op = ops.log[ops.idx];
        if (op.includes("a")) setHIdx((i) => i + 1);
        if (op.includes("t")) setTbIdx((i) => i + 1);
        setOps({ ...ops, idx: ops.idx + 1 });
    }, [ops, editingId, commitTextBoxes]);

    // ── keyboard ──────────────────────────────────────────────────────
    useEffect(() => {
        const h = (e: KeyboardEvent) => {
            if (!pdfDocument) return;
            const mod = e.ctrlKey || e.metaKey;
            if (editingId) {
                // don't steal keys while typing, except Escape which finishes editing
                if (e.key === "Escape") stopEditing();
                return;
            }
            if (mod) {
                const k = e.key.toLowerCase();
                if (k === "z" && !e.shiftKey) {
                    e.preventDefault();
                    undo();
                } else if ((k === "z" && e.shiftKey) || k === "y") {
                    e.preventDefault();
                    redo();
                }
            } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
                e.preventDefault();
                commitTextBoxes(liveTbRef.current.filter((t) => t.id !== selectedId));
                setSelectedId(null);
            } else if (e.key === "Escape") {
                setSelectedId(null);
                setEditingId(null);
            }
        };
        window.addEventListener("keydown", h);
        return () => window.removeEventListener("keydown", h);
    }, [pdfDocument, undo, redo, selectedId, editingId, commitTextBoxes, stopEditing]);

    // ── global pointermove / pointerup for drag ───────────────────────
    useEffect(() => {
        const onMove = (e: PointerEvent) => {
            const ds = dragRef.current;
            if (!ds) return;
            const dx = ((e.clientX - ds.startMouseX) / zoomFactorRef.current) * ds.k;
            const dy = ((e.clientY - ds.startMouseY) / zoomFactorRef.current) * ds.k;
            const minW = MIN_W * ds.k,
                minH = MIN_H * ds.k;

            liveTbRef.current = liveTbRef.current.map((tb) => {
                if (tb.id !== ds.id) return tb;
                if (!ds.handle) return { ...tb, x: ds.origX + dx, y: ds.origY + dy };
                let { x, y, w, h } = tb;
                if (ds.handle.includes("e")) w = Math.max(minW, ds.origW + dx);
                if (ds.handle.includes("s")) h = Math.max(minH, ds.origH + dy);
                if (ds.handle.includes("w")) {
                    x = ds.origX + dx;
                    w = Math.max(minW, ds.origW - dx);
                }
                if (ds.handle.includes("n")) {
                    y = ds.origY + dy;
                    h = Math.max(minH, ds.origH - dy);
                }
                return { ...tb, x, y, w, h };
            });
            forceRender((n) => n + 1); // trigger re-render without going through state
        };

        const onUp = () => {
            if (!dragRef.current) return;
            dragRef.current = null;
            // Commit the live state as a new history entry (a click without movement records nothing)
            commitTextBoxes([...liveTbRef.current]);
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
        };
    }, [commitTextBoxes]);

    // ── drawing coordinates ───────────────────────────────────────────
    const getSvgCoords = (e: React.PointerEvent<SVGSVGElement>, page: number): Point => {
        const rect = e.currentTarget.getBoundingClientRect();
        const dim = pageDimRef.current[page] || { width: rect.width, height: rect.height };
        return {
            x: (e.clientX - rect.left) * (dim.width / rect.width),
            y: (e.clientY - rect.top) * (dim.height / rect.height),
        };
    };

    // ── SVG pointer handlers (draw mode) ─────────────────────────────
    const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>, page: number) => {
        if (isTextMode) {
            // If currently editing a text box, clicking outside exits edit mode
            // without creating a new box.
            if (editingId) {
                stopEditing();
                return;
            }
            // Create new text box (committed once editing finishes). preventDefault stops the follow-up
            // mousedown from stealing focus, so the new textarea keeps focus and typing starts at once.
            e.preventDefault();
            const pt = getSvgCoords(e, page);
            const dim = pageDimRef.current[page] || { width: 600, height: 800, nativeWidth: 600, nativeHeight: 800 };
            const nb: TextBox = {
                id: uid(),
                page,
                x: pt.x * (dim.nativeWidth / dim.width),
                y: pt.y * (dim.nativeHeight / dim.height),
                w: 100,
                h: Math.round(textFontSize * 1.45 + 3),
                text: "",
                fontSize: textFontSize,
                color: textColor,
                pageWidth: dim.nativeWidth,
                pageHeight: dim.nativeHeight,
            };
            liveTbRef.current = [...liveTbRef.current, nb];
            setSelectedId(nb.id);
            setEditingId(nb.id);
            return;
        }
        if (isEraser) {
            e.currentTarget.setPointerCapture(e.pointerId);
            erasingRef.current = true;
            eraseAt(page, getSvgCoords(e, page));
            return;
        }
        if (!isDrawMode) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const pt = getSvgCoords(e, page);
        // Update refs synchronously so pointerUp sees them even when both
        // events fire inside the same React batch (quick click, no drag).
        isDrawingRef.current = true;
        activePageRef.current = page;
        currentPointsRef.current = [pt];
        freePointsRef.current = [pt];
        setIsDrawing(true);
        setActivePage(page);
        setCurrentPoints([pt]);
    };

    // Removes every stroke on `page` that passes within a few px of `pt`.
    const eraseAt = (page: number, pt: Point) => {
        const dim = pageDimRef.current[page];
        if (!dim) return;
        const kept = annotationsRef.current.filter((a) => {
            if (a.page !== page) return true;
            const sx = dim.width / a.width,
                sy = dim.height / a.height;
            const pts = [...a.d.matchAll(/[ML]([-\d.eE+]+),([-\d.eE+]+)/g)].map((m) => ({
                x: Number(m[1]) * sx,
                y: Number(m[2]) * sy,
            }));
            const reach = 10 + (a.strokeWidth * sx) / 2;
            return !pts.some((p, i) => {
                const q = pts[i + 1] ?? p;
                return distToSegment(pt.x, pt.y, p.x, p.y, q.x, q.y) <= reach;
            });
        });
        if (kept.length === annotationsRef.current.length) return;
        annotationsRef.current = kept; // effect syncs it only after render; avoid double-commit within one drag
        commitAnnotations(kept);
    };

    const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>, page: number) => {
        if (erasingRef.current) {
            eraseAt(page, getSvgCoords(e, page));
            return;
        }
        if (!isDrawingRef.current || activePageRef.current !== page) return;
        const pt = getSvgCoords(e, page);
        const free = [...freePointsRef.current, pt];
        freePointsRef.current = free;
        const next = lineMode || e.shiftKey ? [free[0], pt] : free;
        currentPointsRef.current = next;
        setCurrentPoints(next);
    };

    const handleSvgPointerUp = (_e: React.PointerEvent<SVGSVGElement>, page: number) => {
        erasingRef.current = false;
        // Use refs instead of state so this guard works even when pointerDown and
        // pointerUp fire in the same React batch (stale-closure would make the
        // state values appear unchanged).
        if (!isDrawingRef.current || activePageRef.current !== page) return;

        const pts = currentPointsRef.current;
        isDrawingRef.current = false;
        activePageRef.current = null;
        currentPointsRef.current = [];

        setIsDrawing(false);
        setActivePage(null);
        setCurrentPoints([]);

        // Commit the completed stroke outside any state updater so it is never
        // called twice (React Strict Mode double-invokes updater functions, which
        // would corrupt hIdxRef and produce duplicate history entries).
        if (pts.length > 1) {
            const dim = pageDimRef.current[page] || { width: 600, height: 800 };
            commitAnnotations([
                ...annotationsRef.current,
                {
                    page,
                    width: dim.width,
                    height: dim.height,
                    d: toPathD(pts),
                    color,
                    strokeWidth,
                    opacity: tool === "highlighter" ? 0.4 : 1,
                },
            ]);
        }
    };

    // ── text box interaction ──────────────────────────────────────────
    // Move (no handle) or resize (handle) a box; pointermove/up are handled globally above
    const handleDragStart = (e: React.PointerEvent<HTMLDivElement>, id: string, handle?: HandlePos) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const tb = liveTbRef.current.find((t) => t.id === id);
        const d = tb && pageDimRef.current[tb.page];
        if (!tb || !d) return;
        dragRef.current = {
            id,
            handle,
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origX: tb.x,
            origY: tb.y,
            origW: tb.w,
            origH: tb.h,
            k: tb.pageWidth / d.width,
        };
    };

    const handleBoxClick = (e: React.MouseEvent, id: string) => {
        e.stopPropagation();
        // Commit in-progress edit before switching
        if (editingId && editingId !== id) {
            finishEditing(id);
        }
        const tb = liveTbRef.current.find((t) => t.id === id);
        if (!tb) return;
        // Sync toolbar to this box's settings
        setTextFontSize(Math.round(tb.fontSize));
        setTextColor(tb.color);
        // Selecting a box always means editing it: type, move and resize without mode switches
        setSelectedId(id);
        setEditingId(id);
    };

    const handleBoxDelete = (id: string) => {
        commitTextBoxes(liveTbRef.current.filter((t) => t.id !== id));
        setSelectedId(null);
        setEditingId(null);
    };

    // Toolbar edits apply to the selected box too (not only to new ones).
    // commit=false updates live (slider drag); commit=true also pushes undo history.
    const updateSelectedBox = (patch: { color?: string; fontSize?: number }, commit: boolean) => {
        if (!selectedId) return;
        liveTbRef.current = liveTbRef.current.map((tb) => (tb.id === selectedId ? { ...tb, ...patch } : tb));
        if (commit) commitTextBoxes([...liveTbRef.current]);
        else forceRender((n) => n + 1);
    };

    const handleTextColorChange = (c: string) => {
        setTextColor(c);
        updateSelectedBox({ color: c }, true);
    };

    const handleTextChange = (id: string, text: string, needed?: { w: number; h: number }) => {
        // Update live without pushing history on every keystroke; grow (never shrink) to fit the text
        liveTbRef.current = liveTbRef.current.map((tb) =>
            tb.id === id ? { ...tb, text, w: Math.max(tb.w, needed?.w ?? 0), h: Math.max(tb.h, needed?.h ?? 0) } : tb,
        );
        forceRender((n) => n + 1);
    };

    // Deselect text boxes when clicking blank area — but never interfere with draw mode
    const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        // In draw mode the SVG handles everything — don't touch text box state
        if (isDrawMode || isEraser) return;
        // Ignore clicks on a text box, the SVG overlay, the canvas, or the text-tool click-catcher
        // (which creates/finishes boxes itself; deselecting here would undo that)
        if ((e.target as HTMLElement).closest(".tb, .sheet-overlay, .sheet-text-catcher, canvas")) return;
        stopEditing();
    };

    // ── tool select ───────────────────────────────────────────────────
    const handleToolSelect = (t: "pen" | "highlighter" | "text" | "eraser") => {
        if (editingId) stopEditing();
        if (tool === t) {
            setTool(null);
            return;
        }
        setTool(t);
        if (t === "highlighter") {
            setColor("#ffd60a");
            setStrokeWidth(16);
        } else if (t === "pen") {
            setColor("#f4511e");
            setStrokeWidth(3);
        }
    };

    const handleClearAll = () => {
        const a = annotations.length > 0 && commitAnnotations([], false);
        const tb = commitTextBoxes([], false);
        const op = `${a ? "a" : ""}${tb ? "t" : ""}` as Op | "";
        if (op) pushOp(op);
        setSelectedId(null);
        setEditingId(null);
    };

    // ── export ────────────────────────────────────────────────────────
    // Burns strokes and text boxes into a copy of the original PDF
    const buildPdf = async () => {
        const doc = await PDFDocument.load(pdfBytes!);
        const pages = doc.getPages();
        const font = await embedUnicodeFont(doc);

        annotations.forEach((ann) => {
            const pg = pages[ann.page - 1];
            if (!pg) return;
            const { width: pw, height: ph } = pg.getSize();
            const scaleX = pw / ann.width;
            const scaleY = ph / ann.height;
            const transformedD = ann.d
                .split(/(?=[ML])/)
                .map((cmd) => {
                    const ns = cmd.slice(1).split(",").map(Number);
                    if (ns.length < 2 || isNaN(ns[0])) return "";
                    return `${cmd[0]}${ns[0] * scaleX},${ns[1] * scaleY}`;
                })
                .filter(Boolean)
                .join(" ");
            pg.drawSvgPath(transformedD, {
                x: 0,
                y: ph,
                borderColor: hexToRgb(ann.color),
                borderWidth: ann.strokeWidth * scaleX,
                opacity: ann.opacity,
                borderOpacity: ann.opacity,
            });
        });

        liveTbRef.current.forEach((tb) => {
            if (!tb.text.trim()) return;
            const pg = pages[tb.page - 1];
            if (!pg) return;
            const { width: pw, height: ph } = pg.getSize();
            const sx = pw / tb.pageWidth,
                sy = ph / tb.pageHeight;
            const size = tb.fontSize * Math.min(sx, sy);
            pg.drawText(tb.text, {
                x: (tb.x + 1.5) * sx + 0.2 * size,
                // first baseline: 1.5px box border + 0.1em padding + 0.965em (DejaVu baseline in a 1.25 line box); padding scales with font size like on screen
                y: ph - (tb.y + 1.5) * sy - 1.065 * size,
                size,
                font,
                color: hexToRgb(tb.color),
                // pdf-lib counts the trailing space when deciding to wrap, so add its width back to match the browser
                maxWidth: tb.w * sx - 3 * sx - 0.4 * size + font.widthOfTextAtSize(" ", size) + 0.5,
                lineHeight: size * 1.25,
            });
        });

        return doc.save();
    };

    // Inline mode: hand the edited PDF back to the host app (React Native WebView or an iframe shim of it)
    const handleSave = async () => {
        setStatusMessage(t("status.saving"));
        try {
            const bytes = await buildPdf();
            let binary = "";
            for (let i = 0; i < bytes.length; i += 8192) {
                binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
            }
            window.ReactNativeWebView?.postMessage(
                JSON.stringify({ type: "SAVED", pdfBase64: btoa(binary), fileName }),
            );
            setStatusMessage(t("status.saved"));
            setTimeout(() => window.close(), 1500);
        } catch (err) {
            console.error(err);
            setStatusMessage(t("status.saveFailedLong"));
        }
    };

    const handleExport = async () => {
        setStatusMessage(t("status.exporting"));
        try {
            const bytes = await buildPdf();
            const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
            const a = document.createElement("a");
            a.href = url;
            a.download = `revised_${fileName}`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 250);
            setStatusMessage(t("status.exported"));
        } catch (err) {
            console.error(err);
            setStatusMessage(t("status.exportFailed"));
        }
    };

    const hasDoc = Boolean(pdfBytes && pdfDocument);
    const currentPathD = toPathD(currentPoints);

    // Use liveTbRef for rendering so drag feels instant
    const renderBoxes = dragRef.current || editingId ? liveTbRef.current : textBoxes;

    return (
        <div className="app-shell">
            <style>{STYLES}</style>

            <header className="toolbar">
                <div className="toolbar-row">
                    <div className="brand">
                        <span className="brand-mark">
                            <FileText size={18} strokeWidth={2.25} />
                        </span>
                        <span className="brand-text">
                            <span className="brand-title">{t("brand.title")}</span>
                            {hasDoc && (
                                <span className="brand-file" title={fileName}>
                                    {fileName}
                                </span>
                            )}
                        </span>
                    </div>
                    <div className="toolbar-actions">
                        {hasDoc && (
                            <>
                                <div className="seg-group" role="group">
                                    {isTouchDevice && (
                                        <button
                                            type="button"
                                            onClick={() => setTool(null)}
                                            className={`seg-btn ${!tool ? "seg-btn-active" : ""}`}>
                                            <Hand size={16} />
                                            <span className="btn-label">{t("toolbar.pan")}</span>
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => handleToolSelect("pen")}
                                        className={`seg-btn ${tool === "pen" ? "seg-btn-active" : ""}`}>
                                        <PenLine size={16} />
                                        <span className="btn-label">{t("toolbar.pen")}</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleToolSelect("highlighter")}
                                        className={`seg-btn ${tool === "highlighter" ? "seg-btn-active" : ""}`}>
                                        <Highlighter size={16} />
                                        <span className="btn-label">{t("toolbar.highlight")}</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleToolSelect("text")}
                                        className={`seg-btn ${tool === "text" ? "seg-btn-active" : ""}`}>
                                        <Type size={16} />
                                        <span className="btn-label">{t("toolbar.text")}</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleToolSelect("eraser")}
                                        className={`seg-btn ${tool === "eraser" ? "seg-btn-active" : ""}`}>
                                        <Eraser size={16} />
                                        <span className="btn-label">{t("toolbar.eraser")}</span>
                                    </button>
                                </div>

                                <div className="icon-cluster">
                                    <button
                                        type="button"
                                        onClick={undo}
                                        disabled={!canUndo}
                                        className="icon-btn"
                                        title={t("toolbar.undo")}>
                                        <Undo2 size={17} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={redo}
                                        disabled={!canRedo}
                                        className="icon-btn"
                                        title={t("toolbar.redo")}>
                                        <Redo2 size={17} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleClearAll}
                                        disabled={!annotations.length && !textBoxes.length}
                                        className="icon-btn icon-btn-danger"
                                        title={t("toolbar.clearAll")}>
                                        <Trash2 size={17} />
                                    </button>
                                </div>

                                <div className="icon-cluster">
                                    <button type="button" onClick={() => zoomBy(-0.15)} className="icon-btn">
                                        <ZoomOut size={17} />
                                    </button>
                                    <button type="button" onClick={toggleFit} className="zoom-label">
                                        {zoomFactor === 1 ? t("toolbar.fit") : `${Math.round(getEffectiveZoom() * 100)}%`}
                                    </button>
                                    <button type="button" onClick={() => zoomBy(0.15)} className="icon-btn">
                                        <ZoomIn size={17} />
                                    </button>
                                </div>

                                {inline ?
                                    <button type="button" onClick={handleSave} className="btn btn-primary">
                                        <Download size={16} />
                                        <span className="btn-label">{t("toolbar.saveReturn")}</span>
                                    </button>
                                :   <button type="button" onClick={handleExport} className="btn btn-primary">
                                        <Download size={16} />
                                        <span className="btn-label">{t("toolbar.exportPdf")}</span>
                                    </button>
                                }
                            </>
                        )}
                    </div>
                </div>

                {hasDoc && isDrawMode && (
                    <div className="config-bar">
                        <div className="config-item">
                            <span className="config-label">{t("config.color")}</span>
                            <div className="swatches">
                                {COLOR_PRESETS.map((c) => (
                                    <button
                                        key={c}
                                        className={"swatch" + (c === color ? " swatch-active" : "")}
                                        style={{ background: c }}
                                        onClick={() => setColor(c)}
                                    />
                                ))}
                                <input
                                    type="color"
                                    value={color}
                                    onChange={(e) => setColor(e.target.value)}
                                    className="swatch-input"
                                />
                            </div>
                        </div>
                        <div className="config-item config-item-grow">
                            <span className="config-label">{t("config.thickness")}</span>
                            <input
                                type="range"
                                min="1"
                                max="50"
                                value={strokeWidth}
                                onChange={(e) => setStrokeWidth(Number(e.target.value))}
                                className="slider-input"
                            />
                            <span className="config-value">{strokeWidth}px</span>
                        </div>
                        <button
                            type="button"
                            title={t("config.straightLineHint")}
                            onClick={() => setLineMode((v) => !v)}
                            className={`seg-btn ${lineMode ? "seg-btn-active" : ""}`}>
                            <Slash size={16} />
                            <span className="btn-label">{t("config.straightLine")}</span>
                        </button>
                        <span className="badge">
                            {tool === "pen" ? t("badge.penActive") : t("badge.highlightActive")}
                        </span>
                    </div>
                )}

                {hasDoc && isEraser && (
                    <div className="config-bar">
                        <span className="badge">{t("badge.eraserActive")}</span>
                    </div>
                )}

                {hasDoc && isTextMode && (
                    <div className="config-bar">
                        <div className="config-item">
                            <span className="config-label">{t("config.color")}</span>
                            <div className="swatches">
                                {COLOR_PRESETS.map((c) => (
                                    <button
                                        key={c}
                                        className={"swatch" + (c === textColor ? " swatch-active" : "")}
                                        style={{ background: c }}
                                        onClick={() => handleTextColorChange(c)}
                                    />
                                ))}
                                <input
                                    type="color"
                                    value={textColor}
                                    onChange={(e) => handleTextColorChange(e.target.value)}
                                    className="swatch-input"
                                />
                            </div>
                        </div>
                        <div className="config-item config-item-grow">
                            <span className="config-label">{t("config.fontSize")}</span>
                            <input
                                type="range"
                                min="8"
                                max="72"
                                value={textFontSize}
                                onChange={(e) => {
                                    setTextFontSize(Number(e.target.value));
                                    updateSelectedBox({ fontSize: Number(e.target.value) }, false);
                                }}
                                onPointerUp={() => selectedId && commitTextBoxes([...liveTbRef.current])}
                                onKeyUp={() => selectedId && commitTextBoxes([...liveTbRef.current])}
                                className="slider-input"
                            />
                            <span className="config-value">{textFontSize}px</span>
                        </div>
                        <span className="badge">
                            {editingId ?
                                t("badge.editing")
                            : selectedId ?
                                t("badge.selected")
                            :   t("badge.clickToAdd")}
                        </span>
                    </div>
                )}
            </header>

            {statusMessage && <div className="status-bar">{statusMessage}</div>}

            <div
                className="viewport"
                ref={viewportRef}
                onPointerDown={handleViewportPointerDown}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}>
                {!hasDoc ?
                    <div className="empty-state">
                        <div className="empty-icon">
                            <FileText size={28} strokeWidth={1.5} />
                        </div>
                        <p className="empty-title">{t("empty.title")}</p>
                        <p className="empty-copy">{t("empty.copy")}</p>
                    </div>
                : containerWidth === 0 ?
                    null
                :   <div ref={pagesWrapRef} style={{ display: "inline-flex", flexDirection: "column" }}>
                        {Array.from({ length: numPages }, (_, i) => i + 1).map((pageNum) => (
                            <PdfPage
                                key={`${pageNum}-${targetWidth}`}
                                pageNum={pageNum}
                                pdfDocument={pdfDocument!}
                                targetWidth={targetWidth}
                                isDrawMode={isDrawMode || isEraser}
                                isTextMode={isTextMode}
                                annotations={annotations}
                                textBoxes={renderBoxes}
                                isDrawing={isDrawing}
                                activePage={activePage}
                                currentPathD={currentPathD}
                                currentColor={color}
                                currentStrokeWidth={strokeWidth}
                                currentTool={tool}
                                selectedId={selectedId}
                                editingId={editingId}
                                onDimensionsUpdate={(p, w, h, nw, nh) => {
                                    pageDimRef.current[p] = { width: w, height: h, nativeWidth: nw, nativeHeight: nh };
                                }}
                                onDragStart={handleDragStart}
                                onBoxClick={handleBoxClick}
                                onTextChange={handleTextChange}
                                onBoxDelete={handleBoxDelete}
                                onSvgPointerDown={handleSvgPointerDown}
                                onSvgPointerMove={handleSvgPointerMove}
                                onSvgPointerUp={handleSvgPointerUp}
                            />
                        ))}
                    </div>
                }
            </div>
        </div>
    );
}

// ─── styles ───────────────────────────────────────────────────────────────────

const STYLES = `
:root {
    --bg: #f1f2f6; --surface: #fff; --border: #e3e4ea;
    --text: #16171c; --text-soft: #6b6e76;
    --accent: #f4511e; --accent-soft: #fff1ec;
    --danger: #d7263d; --radius: 12px;
}
* { box-sizing: border-box; }
.app-shell { display:flex; flex-direction:column; width:100vw; height:100vh;
    font-family: -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;
    background:var(--bg); color:var(--text); }

.toolbar { background:var(--surface); border-bottom:1px solid var(--border);
    box-shadow:0 1px 0 rgba(16,17,22,.02); z-index:10; }
.toolbar-row { display:flex; align-items:center; justify-content:space-between;
    gap:16px; padding:12px 20px; flex-wrap:nowrap; }

.brand { display:flex; align-items:center; gap:10px; min-width:0; }
.brand-mark { display:flex; align-items:center; justify-content:center;
    width:34px; height:34px; border-radius:9px; background:var(--accent); color:#fff; flex-shrink:0; }
.brand-text { display:flex; flex-direction:column; line-height:1.2; min-width:0; }
.brand-title { font-weight:700; font-size:14.5px; }
.brand-file { font-size:12px; color:var(--text-soft); overflow:hidden;
    text-overflow:ellipsis; white-space:nowrap; max-width:220px; }

.toolbar-actions { display:flex; align-items:center; gap:10px; flex-wrap:nowrap; }
.btn { display:inline-flex; align-items:center; gap:7px; padding:8px 14px;
    border-radius:9px; border:1px solid transparent; font-size:13px; font-weight:600;
    cursor:pointer; transition:background .15s,border-color .15s,transform .05s; white-space:nowrap; }
.btn:active { transform:scale(.97); }
.btn-primary { background:var(--accent); color:#fff; }
.btn-primary:hover { background:#e0440f; }
.seg-group { display:flex; background:#eeeef2; border-radius:10px; padding:3px; gap:2px; }
.seg-btn { display:inline-flex; align-items:center; gap:6px; padding:7px 12px;
    border:none; border-radius:8px; background:transparent; color:var(--text-soft);
    font-size:13px; font-weight:600; cursor:pointer; transition:background .15s,color .15s; }
.seg-btn:hover { color:var(--text); }
.seg-btn-active { background:var(--surface); color:var(--text); box-shadow:0 1px 3px rgba(16,17,22,.12); }

.icon-cluster { display:flex; align-items:center; gap:2px;
    background:#f7f7f9; border-radius:10px; padding:3px; }
.icon-btn { display:flex; align-items:center; justify-content:center;
    width:32px; height:32px; border:none; border-radius:7px; background:transparent;
    color:var(--text); cursor:pointer; transition:background .15s,opacity .15s; }
.icon-btn:hover:not(:disabled) { background:#e9e9ed; }
.icon-btn:disabled { opacity:.35; cursor:not-allowed; }
.icon-btn-danger:hover:not(:disabled) { background:#fdeaec; color:var(--danger); }
.zoom-label { min-width:44px; height:32px; padding:0 6px; border:none; border-radius:7px;
    background:transparent; color:var(--text); font-size:12.5px; font-weight:700;
    cursor:pointer; transition:background .15s; }
.zoom-label:hover { background:#e9e9ed; }

.config-bar { display:flex; align-items:center; gap:22px; padding:10px 20px;
    background:#fafafc; border-top:1px solid var(--border); flex-wrap:wrap; }
.config-item { display:flex; align-items:center; gap:9px; }
.config-item-grow { flex:1; min-width:160px; }
.config-label { font-size:12px; font-weight:600; color:var(--text-soft); flex-shrink:0; }
.config-value { font-size:12px; font-weight:600; color:var(--text-soft); flex-shrink:0; min-width:34px; }
.swatch-input { border:1px solid var(--border); border-radius:7px;
    width:30px; height:26px; padding:0; cursor:pointer; background:transparent; }
.swatches { display:flex; align-items:center; gap:4px; flex-wrap:wrap; }
.swatch { width:18px; height:18px; border-radius:4px; border:2px solid transparent;
    cursor:pointer; padding:0; flex-shrink:0; }
.swatch:hover { border-color:var(--text-soft); }
.swatch-active { border-color:var(--text); }
.slider-input { cursor:pointer; flex:1; accent-color:var(--accent); }
.badge { font-size:11px; font-weight:700; color:var(--accent); background:var(--accent-soft);
    padding:5px 10px; border-radius:999px; text-transform:uppercase; letter-spacing:.02em; }

.status-bar { padding:8px 20px; background:#fff8e8; color:#8a6300;
    font-size:12.5px; font-weight:500; border-bottom:1px solid #f3e7c4; }

.viewport { flex:1; overflow-y:auto; overflow-x:auto; display:flex; touch-action:pan-x pan-y;
    flex-direction:column; align-items:flex-start; padding:28px 12px 60px; gap:24px; }

.empty-state { margin-top:14vh; max-width:360px; text-align:center; color:var(--text-soft); }
.empty-icon { display:inline-flex; align-items:center; justify-content:center;
    width:56px; height:56px; border-radius:16px; background:var(--surface);
    border:1px solid var(--border); color:var(--accent); margin-bottom:14px; }
.empty-title { font-size:15px; font-weight:700; color:var(--text); margin:0 0 6px; }
.empty-copy { font-size:13px; line-height:1.5; margin:0; }

.sheet { position:relative; background:var(--surface); border-radius:var(--radius);
    border:1px solid var(--border); box-shadow:0 12px 28px rgba(16,17,22,.08);
    overflow:hidden; flex-shrink:0; margin:0 auto; }
.sheet-label { position:absolute; top:10px; left:10px;
    background:rgba(22,23,28,.78); color:#fff; padding:3px 9px; border-radius:999px;
    font-size:10.5px; font-weight:600; letter-spacing:.02em; z-index:5; backdrop-filter:blur(2px); }
.sheet-canvas { width:100%; height:100%; display:block; }
.sheet-overlay { position:absolute; inset:0; width:100%; height:100%;
    background:transparent; touch-action:none; }

/* click-catcher layer for text tool on blank page areas */
.sheet-text-catcher { position:absolute; inset:0; width:100%; height:100%;
    background:transparent; cursor:text; }

/* ── text boxes ── */
.tb {
    position: absolute;
    border: 1.5px dashed #adb1ba;
    border-radius: 4px;
    background: transparent;
    overflow: visible;
    user-select: none;
    transition: border-color .12s;
    touch-action: none;
}
.tb:hover { border-color: #4f7ef8; }
.tb-selected {
    border: 1.5px solid #4f7ef8 !important;
    background: rgba(79,126,248,.04);
}

.tb-bar {
    position: absolute;
    left: -1.5px; top: -22px;
    height: 20px;
    display: flex; align-items: center; gap: 2px;
    background: #4f7ef8; color: #fff;
    border-radius: 4px 4px 0 0;
    cursor: grab;
    touch-action: none;
    z-index: 10;
}
.tb-grip { padding: 0 8px; font-size: 13px; line-height: 20px; }
.tb-del {
    border: none; background: transparent; color: #fff;
    width: 20px; height: 20px; font-size: 16px; line-height: 20px;
    cursor: pointer; padding: 0;
}
.tb-del:hover { background: rgba(0,0,0,.25); }

.tb-handle {
    position: absolute;
    background: #fff;
    border: 1.5px solid #4f7ef8;
    border-radius: 2px;
    touch-action: none;
    z-index: 10;
}
.tb-handle:hover { background: #e8effe; }

.tb-display {
    width: 100%; height: 100%;
    padding: 0.1em 0.2em;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: "DejaVuBox", sans-serif;
    font-kerning: none;
    font-variant-ligatures: none;
    line-height: 1.25;
    pointer-events: none;
}
.tb-placeholder { color: #adb1ba; font-style: italic; }

.tb-textarea {
    display: block;
    width: 100%; height: 100%;
    padding: 0.1em 0.2em;
    border: none; outline: none;
    background: rgba(255,255,255,.93);
    resize: none;
    font-family: "DejaVuBox", sans-serif;
    font-kerning: none;
    font-variant-ligatures: none;
    line-height: 1.25;
    white-space: pre-wrap;
    word-break: break-word;
    border-radius: 3px;
    overflow: hidden;
}

@media (max-width:1024px) {
    .toolbar-actions { gap:6px; }
    .btn { padding:6px 10px; }
    .seg-group { padding:2px; gap:1px; }
    .seg-btn { padding:4px 5px; gap:2px; font-size:12px; }
    .icon-cluster { padding:2px; gap:1px; }
    .icon-btn { width:26px; height:26px; }
    .icon-btn svg { width:15px; height:15px; }
    .zoom-label { min-width:30px; height:26px; font-size:10px; padding:0 3px; }
    .badge { display:none; }
    .config-bar { flex-wrap:nowrap; gap:12px; padding:8px 14px; }
    .config-label { display:none; }
    .swatch { width:14px; height:14px; }
    .swatch-input { width:22px; height:22px; }
    .config-value { min-width:26px; font-size:11px; }
}

@media (max-width:850px) {
    .btn-label { display:none; }
}

@media (max-width:720px) {
    .brand-text { display:none; }
    .toolbar-row { gap:6px; padding:8px 10px; }
    .toolbar-actions { gap:3px; }
    .btn { padding:5px 7px; }
    .seg-btn { padding:3px 4px; font-size:11px; }
    .icon-btn svg { width:13px; height:13px; }
    .zoom-label { min-width:26px; height:22px; font-size:9px; padding:0 2px; }
    .swatch { width:12px; height:12px; }
    .swatch-input { width:20px; height:20px; }
    .config-value { min-width:24px; font-size:10px; }
    .config-bar { gap:6px; padding:6px 10px; }
    .viewport { padding:14px 6px 36px; gap:12px; }
}
`;
