import { useEffect, useImperativeHandle, useRef, forwardRef } from "react";
import type { VisualGraphEdge } from "@/lib/graph-layout";
import type { GalaxyCluster, GraphViewMode, UniverseNode } from "@/lib/graph-universe";

export interface UniverseCanvasHandle {
  flyTo: (x: number, y: number, scale?: number) => void;
  zoomBy: (factor: number) => void;
  resetCamera: () => void;
}

interface UniverseCanvasProps {
  nodes: UniverseNode[];
  edges: VisualGraphEdge[];
  galaxies: GalaxyCluster[];
  viewMode: GraphViewMode;
  showNebula: boolean;
  focusHops: 0 | 1 | 2;
  selectedNodeId: string | null;
  selectedGalaxyId: string | null;
  collapsedGalaxies: Set<string>;
  onSelectNode: (nodeId: string | null) => void;
  onSelectGalaxy: (galaxyId: string | null) => void;
  onToggleCollapseGalaxy: (galaxyId: string) => void;
}

interface BgStar {
  x: number;
  y: number;
  r: number;
  phase: number;
  speed: number;
}

const BG_STARS: BgStar[] = Array.from({ length: 170 }, (_, i) => {
  // Deterministic pseudo-random stars so there is zero flicker on re-render
  const s1 = Math.sin(i * 12.9898) * 43758.5453;
  const s2 = Math.sin(i * 78.233) * 43758.5453;
  const s3 = Math.sin(i * 39.425) * 43758.5453;
  return {
    x: s1 - Math.floor(s1),
    y: s2 - Math.floor(s2),
    r: 0.35 + (s3 - Math.floor(s3)) * 1.25,
    phase: (i * 1.37) % (Math.PI * 2),
    speed: 0.35 + ((i * 7) % 10) * 0.11,
  };
});

function computeNeighborhood(
  startId: string,
  edges: VisualGraphEdge[],
  hops: number,
): Set<string> {
  const visited = new Set<string>([startId]);
  let frontier = new Set<string>([startId]);
  for (let h = 0; h < hops; h++) {
    const next = new Set<string>();
    for (const e of edges) {
      if (frontier.has(e.source) && !visited.has(e.target)) {
        visited.add(e.target);
        next.add(e.target);
      }
      if (frontier.has(e.target) && !visited.has(e.source)) {
        visited.add(e.source);
        next.add(e.source);
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }
  return visited;
}

export const UniverseCanvas = forwardRef<UniverseCanvasHandle, UniverseCanvasProps>(
  function UniverseCanvas(
    {
      nodes,
      edges,
      galaxies,
      viewMode,
      showNebula,
      focusHops,
      selectedNodeId,
      selectedGalaxyId,
      collapsedGalaxies,
      onSelectNode,
      onSelectGalaxy,
      onToggleCollapseGalaxy,
    },
    ref,
  ) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const camRef = useRef({
      x: 0,
      y: 0,
      scale: 0.9,
      targetX: 0,
      targetY: 0,
      targetScale: 0.9,
      yaw: 0.35,
      pitch: 0.2,
    });
    const dragOffsetsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
    const hoveredNodeIdRef = useRef<string | null>(null);
    const hoveredGalaxyOrbRef = useRef<string | null>(null);
    const interactionRef = useRef<{
      mode: "none" | "pan" | "orbit3d" | "dragNode";
      nodeId?: string;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      moved: boolean;
    }>({ mode: "none", startX: 0, startY: 0, lastX: 0, lastY: 0, moved: false });

    // Keep latest props in a ref so the animation loop never restarts unnecessarily
    const propsRef = useRef({
      nodes,
      edges,
      galaxies,
      viewMode,
      showNebula,
      focusHops,
      selectedNodeId,
      selectedGalaxyId,
      collapsedGalaxies,
      onSelectNode,
      onSelectGalaxy,
      onToggleCollapseGalaxy,
    });
    propsRef.current = {
      nodes,
      edges,
      galaxies,
      viewMode,
      showNebula,
      focusHops,
      selectedNodeId,
      selectedGalaxyId,
      collapsedGalaxies,
      onSelectNode,
      onSelectGalaxy,
      onToggleCollapseGalaxy,
    };

    const fitCameraToNodes = (nodeList: UniverseNode[]) => {
      const canvas = canvasRef.current;
      if (!canvas || nodeList.length === 0) return;
      const rect = canvas.getBoundingClientRect();
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const n of nodeList) {
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;
      }
      const spanX = Math.max(240, maxX - minX + 180);
      const spanY = Math.max(240, maxY - minY + 180);
      const scale = Math.max(0.32, Math.min(1.25, Math.min(rect.width / spanX, rect.height / spanY)));
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      camRef.current.targetX = cx;
      camRef.current.targetY = cy;
      camRef.current.targetScale = scale;
    };

    useEffect(() => {
      dragOffsetsRef.current.clear();
      fitCameraToNodes(nodes);
    }, [viewMode, nodes.length]);

    useImperativeHandle(ref, () => ({
      flyTo(x: number, y: number, scale = 1.25) {
        camRef.current.targetX = x;
        camRef.current.targetY = y;
        camRef.current.targetScale = Math.max(0.4, Math.min(2.6, scale));
      },
      zoomBy(factor: number) {
        camRef.current.targetScale = Math.max(0.28, Math.min(3.2, camRef.current.targetScale * factor));
      },
      resetCamera() {
        dragOffsetsRef.current.clear();
        camRef.current.yaw = 0.35;
        camRef.current.pitch = 0.2;
        fitCameraToNodes(propsRef.current.nodes);
      },
    }));

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();
        canvas.width = Math.max(1, Math.floor(rect.width * dpr));
        canvas.height = Math.max(1, Math.floor(rect.height * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      resize();
      const ro = new ResizeObserver(resize);
      ro.observe(canvas);

      const getEffectivePos = (n: UniverseNode) => {
        const off = dragOffsetsRef.current.get(n.id);
        return {
          x: n.x + (off?.x ?? 0),
          y: n.y + (off?.y ?? 0),
          z: n.z,
        };
      };

      const projectPoint = (wx: number, wy: number, wz: number, W: number, H: number) => {
        const cam = camRef.current;
        if (propsRef.current.viewMode === "orbit3d") {
          const rx = wx - cam.x;
          const ry = wy - cam.y;
          const rz = wz;
          const cosY = Math.cos(cam.yaw);
          const sinY = Math.sin(cam.yaw);
          const x1 = rx * cosY - rz * sinY;
          const z1 = rx * sinY + rz * cosY;
          const cosP = Math.cos(cam.pitch);
          const sinP = Math.sin(cam.pitch);
          const y2 = ry * cosP - z1 * sinP;
          const z2 = ry * sinP + z1 * cosP;
          const fov = 900;
          const depth = Math.max(160, fov + z2);
          const persp = (fov / depth) * cam.scale;
          return {
            sx: x1 * persp + W / 2,
            sy: y2 * persp + H / 2,
            depth: z2,
            persp,
          };
        }
        return {
          sx: (wx - cam.x) * cam.scale + W / 2,
          sy: (wy - cam.y) * cam.scale + H / 2,
          depth: 0,
          persp: cam.scale,
        };
      };

      const hitTest = (sx: number, sy: number) => {
        const rect = canvas.getBoundingClientRect();
        const W = rect.width;
        const H = rect.height;
        const { nodes: curNodes, galaxies: curGalaxies, collapsedGalaxies: collapsed, viewMode: mode } = propsRef.current;

        // 1. Check collapsed galaxy orbs first
        if (mode === "universe" || mode === "orbit3d") {
          for (const g of curGalaxies) {
            if (!collapsed.has(g.id)) continue;
            const p = projectPoint(g.cx, g.cy, g.cz, W, H);
            const r = Math.max(18, 22 * Math.min(1.4, p.persp));
            if (Math.hypot(sx - p.sx, sy - p.sy) <= r + 6) {
              return { kind: "galaxyOrb" as const, id: g.id };
            }
          }
        }

        // 2. Check visible star nodes
        for (let i = curNodes.length - 1; i >= 0; i--) {
          const n = curNodes[i]!;
          if ((mode === "universe" || mode === "orbit3d") && collapsed.has(n.galaxyId)) continue;
          const ep = getEffectivePos(n);
          const p = projectPoint(ep.x, ep.y, ep.z, W, H);
          const r = n.size * Math.max(0.7, Math.min(1.5, p.persp * 0.95));
          if (Math.hypot(sx - p.sx, sy - p.sy) <= r + 8) {
            return { kind: "node" as const, id: n.id };
          }
        }
        return null;
      };

      const onPointerDown = (e: PointerEvent) => {
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const hit = hitTest(sx, sy);

        if (hit?.kind === "node" && propsRef.current.viewMode !== "orbit3d") {
          interactionRef.current = {
            mode: "dragNode",
            nodeId: hit.id,
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            moved: false,
          };
        } else if (propsRef.current.viewMode === "orbit3d" && !hit) {
          interactionRef.current = {
            mode: "orbit3d",
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            moved: false,
          };
        } else {
          interactionRef.current = {
            mode: "pan",
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            moved: false,
          };
        }
        canvas.setPointerCapture(e.pointerId);
      };

      const onPointerMove = (e: PointerEvent) => {
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const inter = interactionRef.current;

        if (inter.mode !== "none") {
          const dx = e.clientX - inter.lastX;
          const dy = e.clientY - inter.lastY;
          if (Math.hypot(e.clientX - inter.startX, e.clientY - inter.startY) > 4) {
            inter.moved = true;
          }
          if (inter.mode === "dragNode" && inter.nodeId) {
            const cur = dragOffsetsRef.current.get(inter.nodeId) ?? { x: 0, y: 0 };
            dragOffsetsRef.current.set(inter.nodeId, {
              x: cur.x + dx / camRef.current.scale,
              y: cur.y + dy / camRef.current.scale,
            });
          } else if (inter.mode === "orbit3d") {
            camRef.current.yaw += dx * 0.006;
            camRef.current.pitch = Math.max(-1.25, Math.min(1.25, camRef.current.pitch + dy * 0.006));
          } else if (inter.mode === "pan") {
            camRef.current.x -= dx / camRef.current.scale;
            camRef.current.y -= dy / camRef.current.scale;
            camRef.current.targetX = camRef.current.x;
            camRef.current.targetY = camRef.current.y;
          }
          inter.lastX = e.clientX;
          inter.lastY = e.clientY;
          return;
        }

        const hit = hitTest(sx, sy);
        hoveredNodeIdRef.current = hit?.kind === "node" ? hit.id : null;
        hoveredGalaxyOrbRef.current = hit?.kind === "galaxyOrb" ? hit.id : null;
        canvas.style.cursor = hit ? "pointer" : "grab";
      };

      const onPointerUp = (e: PointerEvent) => {
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const wasMoved = interactionRef.current.moved;
        interactionRef.current.mode = "none";

        if (!wasMoved) {
          const hit = hitTest(sx, sy);
          if (hit?.kind === "galaxyOrb") {
            propsRef.current.onToggleCollapseGalaxy(hit.id);
          } else if (hit?.kind === "node") {
            propsRef.current.onSelectNode(hit.id);
          } else {
            propsRef.current.onSelectNode(null);
            propsRef.current.onSelectGalaxy(null);
          }
        }
      };

      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.11 : 0.9;
        camRef.current.targetScale = Math.max(0.28, Math.min(3.2, camRef.current.targetScale * factor));
      };

      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("wheel", onWheel, { passive: false });

      let rafId = 0;

      const draw = (ts: number) => {
        const time = ts * 0.001;
        const rect = canvas.getBoundingClientRect();
        const W = rect.width;
        const H = rect.height;
        const cam = camRef.current;

        // Smooth camera interpolation
        cam.x += (cam.targetX - cam.x) * 0.14;
        cam.y += (cam.targetY - cam.y) * 0.14;
        cam.scale += (cam.targetScale - cam.scale) * 0.14;

        // Gentle auto-orbit in 3D mode when idle
        if (propsRef.current.viewMode === "orbit3d" && interactionRef.current.mode === "none") {
          cam.yaw += 0.0016;
        }

        // 1. Deep space midnight gradient
        const bg = ctx.createRadialGradient(W * 0.48, H * 0.45, 30, W * 0.5, H * 0.5, Math.max(W, H) * 0.85);
        bg.addColorStop(0, "#0b122b");
        bg.addColorStop(0.55, "#060a1a");
        bg.addColorStop(1, "#03050e");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, W, H);

        // 2. Twinkling background starfield
        for (const s of BG_STARS) {
          const alpha = 0.18 + 0.42 * (0.5 + 0.5 * Math.sin(time * s.speed + s.phase));
          ctx.fillStyle = `rgba(214, 228, 255, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(s.x * W, s.y * H, s.r, 0, Math.PI * 2);
          ctx.fill();
        }

        const {
          nodes: curNodes,
          edges: curEdges,
          galaxies: curGalaxies,
          viewMode: mode,
          showNebula: nebulaOn,
          focusHops: hops,
          selectedNodeId: selId,
          selectedGalaxyId: selGalId,
          collapsedGalaxies: collapsed,
        } = propsRef.current;

        const nodeMap = new Map(curNodes.map((n) => [n.id, n]));
        const galaxyMap = new Map(curGalaxies.map((g) => [g.id, g]));
        const hoveredId = hoveredNodeIdRef.current;

        // Determine focus set (either explicit 1-hop / 2-hop focus or hover highlight)
        let focusSet: Set<string> | null = null;
        if (hops > 0 && selId && nodeMap.has(selId)) {
          focusSet = computeNeighborhood(selId, curEdges, hops);
        } else if (hoveredId && nodeMap.has(hoveredId)) {
          focusSet = computeNeighborhood(hoveredId, curEdges, 1);
        } else if (selGalId) {
          const g = galaxyMap.get(selGalId);
          if (g) focusSet = new Set(g.nodeIds);
        }

        // 3. View-mode guides (Nebula halos, Orbit rings, or Skill Tree columns)
        if (mode === "rings") {
          const center = projectPoint(0, 0, 0, W, H);
          const ringRadii = [145, 285, 425];
          const ringLabels = ["1-Hop Orbit", "2-Hop Orbit", "Outer Orbit"];
          ringRadii.forEach((rr, idx) => {
            const sr = rr * cam.scale;
            ctx.strokeStyle = "rgba(129, 140, 248, 0.18)";
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 6]);
            ctx.beginPath();
            ctx.arc(center.sx, center.sy, sr, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.font = "500 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
            ctx.fillStyle = "rgba(148, 163, 184, 0.45)";
            ctx.textAlign = "center";
            ctx.fillText(ringLabels[idx]!, center.sx, center.sy - sr - 6);
          });
        } else if (mode === "skilltree") {
          // Subtle tier labels across columns
          const tiers = new Map<number, number>();
          for (const n of curNodes) {
            if (typeof n.layer === "number" && !tiers.has(n.layer)) {
              tiers.set(n.layer, n.x);
            }
          }
          for (const [tier, wx] of tiers.entries()) {
            const p = projectPoint(wx, -260, 0, W, H);
            ctx.strokeStyle = "rgba(129, 140, 248, 0.08)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(p.sx, 28);
            ctx.lineTo(p.sx, H - 28);
            ctx.stroke();
            ctx.font = "600 10px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
            ctx.fillStyle = "rgba(148, 163, 184, 0.5)";
            ctx.textAlign = "center";
            ctx.fillText(tier === 0 ? "ORIGIN HUBS" : `TIER ${tier}`, p.sx, 22);
          }
        } else if (nebulaOn && (mode === "universe" || mode === "orbit3d")) {
          for (const g of curGalaxies) {
            if (collapsed.has(g.id)) continue;
            const p = projectPoint(g.cx, g.cy, g.cz, W, H);
            const rad = g.radius * p.persp;
            const dimmed = Boolean(selGalId && selGalId !== g.id);
            const grad = ctx.createRadialGradient(p.sx, p.sy, 8, p.sx, p.sy, rad);
            grad.addColorStop(0, `${g.color}${dimmed ? "0b" : "22"}`);
            grad.addColorStop(0.6, `${g.color}${dimmed ? "04" : "0a"}`);
            grad.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(p.sx, p.sy, rad, 0, Math.PI * 2);
            ctx.fill();

            if (rad > 36) {
              ctx.font = "600 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
              ctx.fillStyle = dimmed ? "rgba(148, 163, 184, 0.2)" : `${g.color}cc`;
              ctx.textAlign = "center";
              ctx.fillText(g.name.toUpperCase(), p.sx, p.sy - rad * 0.8);
            }
          }
        }

        // Helper to resolve rendered endpoint (collapses to galaxy orb if collapsed)
        const endpointForNode = (n: UniverseNode) => {
          if ((mode === "universe" || mode === "orbit3d") && collapsed.has(n.galaxyId)) {
            const g = galaxyMap.get(n.galaxyId);
            if (g) return projectPoint(g.cx, g.cy, g.cz, W, H);
          }
          const ep = getEffectivePos(n);
          return projectPoint(ep.x, ep.y, ep.z, W, H);
        };

        // 4. Constellation Threads + Travelling Light Pulses
        for (let i = 0; i < curEdges.length; i++) {
          const e = curEdges[i]!;
          const a = nodeMap.get(e.source);
          const b = nodeMap.get(e.target);
          if (!a || !b) continue;
          if (
            (mode === "universe" || mode === "orbit3d") &&
            collapsed.has(a.galaxyId) &&
            collapsed.has(b.galaxyId) &&
            a.galaxyId === b.galaxyId
          ) {
            continue;
          }

          const pa = endpointForNode(a);
          const pb = endpointForNode(b);
          const isHighlighted = Boolean(focusSet && focusSet.has(a.id) && focusSet.has(b.id));
          const isDimmed = Boolean(focusSet && !isHighlighted);

          ctx.strokeStyle = isHighlighted
            ? "rgba(205, 222, 255, 0.78)"
            : isDimmed
              ? "rgba(100, 116, 139, 0.07)"
              : "rgba(148, 180, 255, 0.24)";
          ctx.lineWidth = isHighlighted ? 1.6 : 0.9;

          ctx.beginPath();
          if (mode === "skilltree") {
            const midX = (pa.sx + pb.sx) / 2;
            ctx.moveTo(pa.sx, pa.sy);
            ctx.bezierCurveTo(midX, pa.sy, midX, pb.sy, pb.sx, pb.sy);
          } else {
            ctx.moveTo(pa.sx, pa.sy);
            ctx.lineTo(pb.sx, pb.sy);
          }
          ctx.stroke();

          // Travelling light pulse along highlighted threads (and gentle ambient pulses)
          if (isHighlighted || (!focusSet && i % 4 === 0)) {
            const prog = (time * 0.28 + i * 0.19) % 1;
            const px = pa.sx + (pb.sx - pa.sx) * prog;
            const py = pa.sy + (pb.sy - pa.sy) * prog;
            ctx.fillStyle = isHighlighted ? "rgba(232, 242, 255, 0.95)" : "rgba(165, 198, 255, 0.42)";
            ctx.beginPath();
            ctx.arc(px, py, isHighlighted ? 2.1 : 1.3, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // 5. Render Collapsed Galaxy Orbs
        if (mode === "universe" || mode === "orbit3d") {
          for (const g of curGalaxies) {
            if (!collapsed.has(g.id)) continue;
            const p = projectPoint(g.cx, g.cy, g.cz, W, H);
            const r = Math.max(18, 22 * Math.min(1.4, p.persp));
            const isHover = hoveredGalaxyOrbRef.current === g.id;

            const halo = ctx.createRadialGradient(p.sx, p.sy, 4, p.sx, p.sy, r * 2.6);
            halo.addColorStop(0, `${g.color}aa`);
            halo.addColorStop(0.5, `${g.color}33`);
            halo.addColorStop(1, "rgba(0,0,0,0)");
            ctx.fillStyle = halo;
            ctx.beginPath();
            ctx.arc(p.sx, p.sy, r * 2.6, 0, Math.PI * 2);
            ctx.fill();

            // Orbital ring
            ctx.strokeStyle = isHover ? "#ffffff" : `${g.color}cc`;
            ctx.lineWidth = isHover ? 2 : 1.4;
            ctx.beginPath();
            ctx.ellipse(p.sx, p.sy, r * 1.45, r * 0.62, -0.35, 0, Math.PI * 2);
            ctx.stroke();

            // Core orb
            ctx.fillStyle = "#0b1128";
            ctx.beginPath();
            ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = g.color;
            ctx.lineWidth = 2;
            ctx.stroke();

            ctx.font = "700 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
            ctx.fillStyle = "#ffffff";
            ctx.textAlign = "center";
            ctx.fillText(`+${g.nodeIds.length}`, p.sx, p.sy + 4);

            ctx.font = "600 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif";
            ctx.fillStyle = "#e2e8f0";
            ctx.fillText(`${g.name} (click to expand)`, p.sx, p.sy + r + 16);
          }
        }

        // 6. Render Glowing Star Nodes (depth-sorted in 3D)
        const projectedNodes = curNodes
          .filter((n) => !((mode === "universe" || mode === "orbit3d") && collapsed.has(n.galaxyId)))
          .map((n) => {
            const ep = getEffectivePos(n);
            const p = projectPoint(ep.x, ep.y, ep.z, W, H);
            return { n, ...p };
          });

        if (mode === "orbit3d") {
          projectedNodes.sort((a, b) => b.depth - a.depth);
        }

        // Screen-space collision boxes so labels NEVER pile on top of each other
        const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

        for (const item of projectedNodes) {
          const { n, sx, sy, persp } = item;
          if (sx < -60 || sx > W + 60 || sy < -60 || sy > H + 60) continue;

          const isSelected = n.id === selId;
          const isHovered = n.id === hoveredId;
          const isHighlighted = !focusSet || focusSet.has(n.id);
          const alpha = isHighlighted ? 1 : 0.16;

          const r = n.size * Math.max(0.65, Math.min(1.5, persp * 0.92));

          // Star bloom halo
          const glowR = r * (isSelected || isHovered ? 4.4 : 2.8);
          const halo = ctx.createRadialGradient(sx, sy, r * 0.2, sx, sy, glowR);
          halo.addColorStop(0, `${n.color}${alpha < 0.5 ? "22" : "88"}`);
          halo.addColorStop(0.5, `${n.color}${alpha < 0.5 ? "08" : "24"}`);
          halo.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
          ctx.fill();

          // Star body + hot white core
          ctx.globalAlpha = alpha;
          ctx.fillStyle = n.color;
          ctx.beginPath();
          ctx.arc(sx, sy, r, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(sx, sy, r * 0.42, 0, Math.PI * 2);
          ctx.fill();

          if (isSelected || isHovered) {
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(sx, sy, r + 4.5, 0, Math.PI * 2);
            ctx.stroke();
          }

          // Smart anti-overlap labels
          const mustShow = isSelected || isHovered;
          const wantShow =
            mustShow ||
            (focusSet !== null && focusSet.has(n.id)) ||
            n.degree >= 3 ||
            cam.scale >= 1.15 ||
            curNodes.length <= 28;

          if (wantShow && isHighlighted) {
            const text = n.label.length > 26 ? `${n.label.slice(0, 24)}…` : n.label;
            ctx.font = `${mustShow ? "600" : "500"} 11.5px -apple-system, BlinkMacSystemFont, Inter, sans-serif`;
            const tw = ctx.measureText(text).width + 10;
            const lx = sx - tw / 2;
            const ly = sy + r + 5;
            const box = { x1: lx, y1: ly, x2: lx + tw, y2: ly + 16 };

            const collides =
              !mustShow &&
              placedLabels.some(
                (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2),
              );

            if (!collides) {
              placedLabels.push(box);
              ctx.textAlign = "center";
              ctx.fillStyle = mustShow ? "#ffffff" : "rgba(226, 232, 240, 0.9)";
              ctx.fillText(text, sx, ly + 11);
            }
          }

          ctx.globalAlpha = 1;
        }

        // 7. Floating Mini-Map (bottom-right)
        if (curNodes.length > 0 && W > 420 && H > 280) {
          const mmW = 128;
          const mmH = 84;
          const mmX = W - mmW - 14;
          const mmY = H - mmH - 14;

          ctx.fillStyle = "rgba(8, 13, 30, 0.78)";
          ctx.strokeStyle = "rgba(129, 140, 248, 0.25)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(mmX, mmY, mmW, mmH, 8);
          ctx.fill();
          ctx.stroke();

          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (const n of curNodes) {
            if (n.x < minX) minX = n.x;
            if (n.x > maxX) maxX = n.x;
            if (n.y < minY) minY = n.y;
            if (n.y > maxY) maxY = n.y;
          }
          const spanX = Math.max(100, maxX - minX);
          const spanY = Math.max(100, maxY - minY);
          const pad = 10;

          for (const n of curNodes) {
            const nx = mmX + pad + ((n.x - minX) / spanX) * (mmW - pad * 2);
            const ny = mmY + pad + ((n.y - minY) / spanY) * (mmH - pad * 2);
            ctx.fillStyle = n.id === selId ? "#ffffff" : n.color;
            ctx.beginPath();
            ctx.arc(nx, ny, n.id === selId ? 2.6 : 1.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        rafId = requestAnimationFrame(draw);
      };

      rafId = requestAnimationFrame(draw);

      return () => {
        cancelAnimationFrame(rafId);
        ro.disconnect();
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("pointerup", onPointerUp);
        canvas.removeEventListener("wheel", onWheel);
      };
    }, []);

    return (
      <canvas
        ref={canvasRef}
        className="h-full w-full block touch-none select-none"
        aria-label="Interactive Octo Universe Graph Canvas"
      />
    );
  },
);
