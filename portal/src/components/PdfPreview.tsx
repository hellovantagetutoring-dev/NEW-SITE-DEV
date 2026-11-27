"use client";

import { useEffect, useRef, useState } from "react";

type PdfPage = {
  getViewport: (opts: { scale: number }) => { width: number; height: number };
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }) => { promise: Promise<void>; cancel?: () => void };
};

type PdfDoc = {
  numPages: number;
  getPage: (n: number) => Promise<PdfPage>;
  destroy: () => Promise<void>;
};

type PdfjsLib = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument: (src: {
    url?: string;
    data?: Uint8Array;
    disableAutoFetch?: boolean;
    disableStream?: boolean;
    disableRange?: boolean;
  }) => {
    promise: Promise<PdfDoc>;
    onProgress?: ((p: { loaded: number; total: number }) => void) | null;
  };
};

const WORKER_SRC = "/pdf.worker.min.mjs";

let pdfjsPromise: Promise<PdfjsLib> | null = null;

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((pdfjs) => {
      const lib = pdfjs as unknown as PdfjsLib;
      if (lib.GlobalWorkerOptions.workerSrc !== WORKER_SRC) {
        lib.GlobalWorkerOptions.workerSrc = WORKER_SRC;
      }
      return lib;
    });
  }
  return pdfjsPromise;
}

// Warm the worker as soon as this module is imported (class workspace).
if (typeof window !== "undefined") {
  void loadPdfJs();
}

function drawWatermark(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  line1: string,
  line2: string,
  code: string
) {
  // Match download stamp: single footer line only (no diagonal overlay).
  ctx.save();
  ctx.globalAlpha = 0.88;
  ctx.fillStyle = "#59595f";
  const footerSize = Math.max(15, width * 0.0155);
  ctx.font = `600 ${footerSize}px Helvetica, Arial, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const x = width * 0.04;
  const y = height - footerSize * 1.05;
  const codeBit = code ? ` · Code ${code}` : "";
  ctx.fillText(`Prepared for ${line1} · ${line2}${codeBit} · Do not share`, x, y);
  ctx.restore();
}

export function PdfPreview({
  fileId,
  label,
  watermarkName,
  watermarkEmail,
}: {
  fileId: string;
  label: string;
  watermarkName: string;
  watermarkEmail: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<PdfDoc | null>(null);
  const [zoom, setZoom] = useState(100);
  const [mode, setMode] = useState<"continuous" | "fit">("fit");
  const [pageCount, setPageCount] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadPct, setLoadPct] = useState(0);
  const [loadPhase, setLoadPhase] = useState("Preparing…");
  const [renderKey, setRenderKey] = useState(0);
  const [fitPct, setFitPct] = useState(100);
  const [fullscreen, setFullscreen] = useState(false);
  const [wm, setWm] = useState({
    name: watermarkName,
    email: watermarkEmail,
    code: "",
  });

  useEffect(() => {
    setWm((prev) => ({
      ...prev,
      name: watermarkName,
      email: watermarkEmail,
    }));
  }, [watermarkName, watermarkEmail]);

  // Load PDF once per file - watermark is painted client-side and must not reload the doc.
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setPageCount(0);
    setLoadPct(6);
    setLoadPhase("Fetching file…");

    (async () => {
      try {
        // Start pdf.js + signed URL in parallel (biggest wall-clock win).
        const pdfjsReady = loadPdfJs();
        const metaReady = fetch(`/api/download/${fileId}?inline=1`, {
          credentials: "same-origin",
        }).then(async (metaRes) => {
          if (!metaRes.ok) throw new Error("preview url failed");
          return (await metaRes.json()) as {
            url?: string;
            watermark?: { fullName?: string; email?: string; code?: string };
          };
        });

        if (docRef.current) await docRef.current.destroy().catch(() => undefined);

        let doc: PdfDoc | null = null;
        const pdfjs = await pdfjsReady;
        if (cancelled) return;
        setLoadPct(18);
        setLoadPhase("Opening PDF…");

        try {
          const meta = await metaReady;
          if (!meta.url) throw new Error("missing url");
          if (meta.watermark) {
            setWm({
              name: meta.watermark.fullName || watermarkName,
              email: meta.watermark.email || watermarkEmail,
              code: meta.watermark.code || "",
            });
          }
          if (cancelled) return;
          setLoadPct(28);
          setLoadPhase("Streaming pages…");

          const task = pdfjs.getDocument({
            url: meta.url,
            disableAutoFetch: false,
            disableStream: false,
            disableRange: false,
          });
          task.onProgress = (p) => {
            if (cancelled || !p.total) return;
            const pct = Math.min(88, 28 + Math.round((p.loaded / p.total) * 55));
            setLoadPct(pct);
          };
          doc = (await task.promise) as unknown as PdfDoc;
        } catch {
          setLoadPhase("Loading via secure proxy…");
          const proxyRes = await fetch(`/api/download/${fileId}?inline=1&proxy=1`, {
            credentials: "same-origin",
          });
          if (!proxyRes.ok) throw new Error("proxy failed");
          const nameHeader = proxyRes.headers.get("X-Vantage-Watermark-Name");
          const emailHeader = proxyRes.headers.get("X-Vantage-Watermark-Email");
          const codeHeader = proxyRes.headers.get("X-Vantage-Watermark-Code");
          setWm({
            name: nameHeader ? decodeURIComponent(nameHeader) : watermarkName,
            email: emailHeader ? decodeURIComponent(emailHeader) : watermarkEmail,
            code: codeHeader || "",
          });
          const data = new Uint8Array(await proxyRes.arrayBuffer());
          if (cancelled) return;
          setLoadPct(70);
          const task = pdfjs.getDocument({ data });
          doc = (await task.promise) as unknown as PdfDoc;
        }

        if (cancelled) {
          await doc.destroy().catch(() => undefined);
          return;
        }
        docRef.current = doc;
        setPageCount(doc.numPages);
        setLoadPct(92);
        setLoadPhase("Rendering first page…");
        setStatus("ready");
        setRenderKey((k) => k + 1);
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      docRef.current?.destroy().catch(() => undefined);
      docRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when file changes
  }, [fileId]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setRenderKey((k) => k + 1), 180);
    });
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    function onFsChange() {
      const node = rootRef.current;
      setFullscreen(!!node && document.fullscreenElement === node);
    }
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    if (status !== "ready" || !docRef.current || !pagesRef.current || !stageRef.current) return;
    const doc = docRef.current;
    const host = pagesRef.current;
    const stage = stageRef.current;
    let cancelled = false;
    const observers: IntersectionObserver[] = [];
    const renderTasks: { cancel?: () => void }[] = [];
    const markName = wm.name;
    const markEmail = wm.email;
    const markCode = wm.code;

    (async () => {
      host.replaceChildren();
      const first = await doc.getPage(1);
      if (cancelled) return;
      const unit = first.getViewport({ scale: 1 });
      const available = Math.max(260, stage.clientWidth - 28);
      const fitScale = available / unit.width;
      const cssScale = mode === "fit" ? fitScale : zoom / 100;
      setFitPct(Math.round(fitScale * 100));

      // Inline preview: keep DPR low for first paint speed; fullscreen uses device pixels.
      const dpr = fullscreen
        ? Math.min(window.devicePixelRatio || 1, 2)
        : Math.min(window.devicePixelRatio || 1, 1.25);

      async function paintPage(n: number, canvas: HTMLCanvasElement) {
        if (cancelled) return;
        const pdfPage = await doc.getPage(n);
        if (cancelled) return;
        const layout = pdfPage.getViewport({ scale: cssScale });
        const renderVp = pdfPage.getViewport({ scale: cssScale * dpr });
        canvas.width = Math.floor(renderVp.width);
        canvas.height = Math.floor(renderVp.height);
        canvas.style.width = `${Math.floor(layout.width)}px`;
        canvas.style.height = `${Math.floor(layout.height)}px`;
        canvas.dataset.rendered = "1";
        canvas.classList.add("is-painted");
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        const task = pdfPage.render({ canvasContext: ctx, viewport: renderVp });
        renderTasks.push(task);
        await task.promise;
        if (cancelled) return;
        drawWatermark(ctx, canvas.width, canvas.height, markName, markEmail, markCode);
      }

      // Paint page 1 immediately so the stage feels instant; build the rest after.
      const page1 = document.createElement("canvas");
      page1.className = "pdf-preview-page";
      page1.dataset.page = "1";
      page1.style.width = `${Math.floor(unit.width * cssScale)}px`;
      page1.style.height = `${Math.floor(unit.height * cssScale)}px`;
      page1.style.background = "#fff";
      host.appendChild(page1);
      await paintPage(1, page1);
      if (cancelled) return;
      setLoadPct(100);

      const placeholders: HTMLCanvasElement[] = [page1];
      for (let n = 2; n <= doc.numPages; n++) {
        const canvas = document.createElement("canvas");
        canvas.className = "pdf-preview-page";
        canvas.dataset.page = String(n);
        canvas.style.width = `${Math.floor(unit.width * cssScale)}px`;
        canvas.style.height = `${Math.floor(unit.height * cssScale)}px`;
        canvas.style.background = "#fff";
        host.appendChild(canvas);
        placeholders.push(canvas);
      }

      if (placeholders[1]) {
        void paintPage(2, placeholders[1]);
      }

      for (let i = 2; i < placeholders.length; i++) {
        const canvas = placeholders[i];
        const io = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting || canvas.dataset.rendered === "1") continue;
              io.unobserve(canvas);
              void paintPage(i + 1, canvas);
            }
          },
          { root: stage, rootMargin: "320px 0px" }
        );
        observers.push(io);
        io.observe(canvas);
      }
    })();

    return () => {
      cancelled = true;
      observers.forEach((o) => o.disconnect());
      renderTasks.forEach((t) => t.cancel?.());
    };
  }, [status, mode, zoom, renderKey, pageCount, fullscreen, wm.name, wm.email, wm.code]);

  async function toggleFullscreen() {
    const node = rootRef.current;
    if (!node) return;
    try {
      if (document.fullscreenElement === node) {
        await document.exitFullscreen();
      } else {
        await node.requestFullscreen();
      }
    } catch {
      setFullscreen((v) => !v);
    }
  }

  const shownZoom = mode === "fit" ? fitPct : zoom;
  const showLoader = status === "loading" || (status === "ready" && loadPct < 100);

  return (
    <div
      ref={rootRef}
      className={`pdf-preview${fullscreen ? " pdf-preview-fs" : ""}`}
    >
      <div className="pdf-preview-toolbar">
        <span className="pdf-preview-label">
          {label}
          {pageCount ? ` · ${pageCount} pages` : ""}
          {fullscreen ? " · full res" : ""}
        </span>
        <div className="pdf-preview-controls">
          <label className="pdf-zoom">
            <span className="muted">Zoom</span>
            <input
              type="range"
              min={60}
              max={200}
              step={5}
              value={mode === "fit" ? shownZoom : zoom}
              onChange={(e) => {
                setMode("continuous");
                setZoom(Number(e.target.value));
              }}
              aria-label="Zoom"
            />
            <span>{shownZoom}%</span>
          </label>
          <div className="tabs" role="tablist" aria-label="Preview mode">
            <button
              type="button"
              className="tab"
              data-active={mode === "continuous"}
              onClick={() => setMode("continuous")}
            >
              Continuous
            </button>
            <button
              type="button"
              className="tab"
              data-active={mode === "fit"}
              onClick={() => setMode("fit")}
            >
              Fit width
            </button>
          </div>
          <button
            type="button"
            className="btn btn-primary pdf-fullscreen-btn"
            onClick={() => void toggleFullscreen()}
            aria-pressed={fullscreen}
          >
            {fullscreen ? "Exit full screen" : "Full screen"}
          </button>
        </div>
      </div>

      <div ref={stageRef} className="pdf-preview-stage">
        {showLoader && (
          <div className="pdf-preview-loading" aria-live="polite" aria-busy="true">
            <div className="pdf-preview-skel" aria-hidden="true">
              <div className="pdf-preview-skel-bar" />
              <div className="pdf-preview-skel-bar short" />
              <div className="pdf-preview-skel-block" />
              <div className="pdf-preview-skel-bar" />
              <div className="pdf-preview-skel-bar mid" />
              <div className="pdf-preview-skel-bar short" />
            </div>
            <div className="pdf-preview-load-meta">
              <div className="pdf-preview-spinner" aria-hidden="true" />
              <p className="pdf-preview-load-label">{loadPhase}</p>
              <div className="pdf-preview-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={loadPct}>
                <span style={{ width: `${Math.max(8, loadPct)}%` }} />
              </div>
              <p className="muted pdf-preview-load-pct">{loadPct}%</p>
            </div>
          </div>
        )}
        {status === "error" && (
          <div className="pdf-preview-fallback">
            <p className="muted">Preview could not load. Use Download above to open the PDF.</p>
          </div>
        )}
        <div
          ref={pagesRef}
          className="pdf-preview-pages"
          hidden={status !== "ready"}
          style={showLoader && status === "ready" ? { position: "absolute", inset: 0, opacity: 0 } : undefined}
        />
      </div>
    </div>
  );
}
