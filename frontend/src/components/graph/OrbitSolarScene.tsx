import { useEffect, useImperativeHandle, useRef, forwardRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { VisualGraphEdge } from "@/lib/graph-layout";
import type { UniverseNode } from "@/lib/graph-universe";

export type OrbitViewPreset = "angle" | "top" | "edge";

export interface PlanetAnchor {
  nodeId: string;
  x: number;
  y: number;
  radiusPx: number;
}

export interface OrbitSolarHandle {
  setView: (preset: OrbitViewPreset) => void;
  resetCamera: () => void;
  zoomBy: (factor: number) => void;
}

interface OrbitSolarSceneProps {
  nodes: UniverseNode[];
  edges: VisualGraphEdge[];
  selectedNodeId: string | null;
  paused: boolean;
  sunLabel: string;
  onSelect: (nodeId: string | null) => void;
  onHover?: (nodeId: string | null) => void;
  onAnchor?: (anchor: PlanetAnchor | null) => void;
}

const GOLD = "#FFC145";
const VIEW_VECTORS: Record<OrbitViewPreset, [number, number, number]> = {
  angle: [0, 15.5, 27],
  top: [0, 34, 0.01],
  edge: [0.01, 1.8, 30],
};

let cachedGlow: THREE.Texture | null = null;
function glowTexture(): THREE.Texture {
  if (cachedGlow) return cachedGlow;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.12, "rgba(255,244,214,0.92)");
  g.addColorStop(0.32, "rgba(255,193,69,0.42)");
  g.addColorStop(0.62, "rgba(139,123,255,0.12)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  cachedGlow = texture;
  return texture;
}

function buildStarfield(count: number, inner: number, outer: number, size: number, opacity: number) {
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const tints = [
    new THREE.Color("#ffffff"),
    new THREE.Color("#cfe0ff"),
    new THREE.Color("#8b7bff"),
    new THREE.Color("#9fe9f5"),
    new THREE.Color("#ffd9a0"),
  ];

  for (let i = 0; i < count; i++) {
    const r = inner + Math.random() * (outer - inner);
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.cos(phi) * 0.62;
    positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

    const tint = tints[Math.floor(Math.random() * tints.length)]!;
    const brightness = 0.35 + Math.random() * 0.65;
    colors[i * 3] = tint.r * brightness;
    colors[i * 3 + 1] = tint.g * brightness;
    colors[i * 3 + 2] = tint.b * brightness;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));

  const material = new THREE.PointsMaterial({
    size,
    vertexColors: true,
    transparent: true,
    opacity,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
    map: glowTexture(),
  });

  return new THREE.Points(geometry, material);
}

function ringGeometry(radius: number, tilt: number, segments = 180) {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push(
      new THREE.Vector3(
        Math.cos(a) * radius,
        Math.sin(a) * radius * Math.sin(tilt),
        Math.sin(a) * radius,
      ),
    );
  }
  return new THREE.BufferGeometry().setFromPoints(pts);
}

function createRenderer(): THREE.WebGLRenderer | null {
  try {
    return new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  } catch {
    try {
      return new THREE.WebGLRenderer({ antialias: false, powerPreference: "default" });
    } catch {
      return null;
    }
  }
}

interface Body {
  nodeId: string;
  node: UniverseNode;
  ringRadius: number;
  tilt: number;
  planetRadius: number;
  mesh: THREE.Mesh;
  halo: THREE.Sprite;
  ring: THREE.Line;
  saturnRing?: THREE.Mesh;
  speed: number;
  angle: number;
}

export const OrbitSolarScene = forwardRef<OrbitSolarHandle, OrbitSolarSceneProps>(
  function OrbitSolarScene(
    { nodes, edges, selectedNodeId, paused, sunLabel, onSelect, onHover, onAnchor },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const labelLayerRef = useRef<HTMLDivElement | null>(null);

    const callbacksRef = useRef({ onSelect, onHover, onAnchor });
    callbacksRef.current = { onSelect, onHover, onAnchor };

    const engineRef = useRef<{
      setData: (n: UniverseNode[], e: VisualGraphEdge[], sun: string) => void;
      setSelected: (id: string | null) => void;
      setPaused: (p: boolean) => void;
      setView: (preset: OrbitViewPreset) => void;
      resetCamera: () => void;
      zoomBy: (factor: number) => void;
      dispose: () => void;
    } | null>(null);

    useImperativeHandle(ref, () => ({
      setView(preset: OrbitViewPreset) {
        engineRef.current?.setView(preset);
      },
      resetCamera() {
        engineRef.current?.resetCamera();
      },
      zoomBy(factor: number) {
        engineRef.current?.zoomBy(factor);
      },
    }));

    useEffect(() => {
      const container = containerRef.current;
      const labelLayer = labelLayerRef.current;
      if (!container || !labelLayer) return;

      const renderer = createRenderer();
      if (!renderer) return;

      const scene = new THREE.Scene();
      scene.fog = new THREE.FogExp2(0x05071a, 0.0068);

      const camera = new THREE.PerspectiveCamera(
        42,
        container.clientWidth / Math.max(1, container.clientHeight),
        0.1,
        500,
      );
      camera.position.set(...VIEW_VECTORS.angle);

      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(container.clientWidth, container.clientHeight);
      renderer.setClearColor(0x05071a, 1);
      renderer.domElement.style.display = "block";
      renderer.domElement.style.touchAction = "none";
      container.appendChild(renderer.domElement);

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.06;
      controls.rotateSpeed = 0.55;
      controls.zoomSpeed = 0.72;
      controls.minDistance = 8;
      controls.maxDistance = 95;
      controls.maxPolarAngle = Math.PI * 0.92;
      controls.minPolarAngle = Math.PI * 0.04;
      controls.autoRotate = true;
      controls.autoRotateSpeed = 0.22;
      controls.target.set(0, 0, 0);

      // Environment lighting + 3,500 multi-tinted stars + 3 nebulae
      scene.add(new THREE.AmbientLight(0x5560a8, 0.65));
      scene.add(new THREE.PointLight(0xffc145, 340, 140, 1.65));

      const farStars = buildStarfield(2400, 120, 240, 1.5, 0.75);
      const midStars = buildStarfield(900, 60, 120, 2.1, 0.6);
      scene.add(farStars, midStars);

      for (const [color, pos, scale, opacity] of [
        ["#8b7bff", [-70, 24, -110], 150, 0.1],
        ["#4fd8e8", [86, -18, -120], 130, 0.075],
        ["#ff6f9c", [40, 55, 130], 110, 0.05],
      ] as [string, [number, number, number], number, number][]) {
        const sprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: glowTexture(),
            color: new THREE.Color(color),
            transparent: true,
            opacity,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
          }),
        );
        sprite.position.set(...pos);
        sprite.scale.setScalar(scale);
        scene.add(sprite);
      }

      // Golden central sun
      const starGroup = new THREE.Group();
      const starBody = new THREE.Mesh(
        new THREE.SphereGeometry(1.15, 48, 32),
        new THREE.MeshBasicMaterial({ color: new THREE.Color("#ffe6a8") }),
      );
      const starHalo = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: glowTexture(),
          color: new THREE.Color(GOLD),
          transparent: true,
          opacity: 0.85,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        }),
      );
      starHalo.scale.setScalar(9);
      const starCorona = starHalo.clone();
      (starCorona.material as THREE.SpriteMaterial).opacity = 0.28;
      starCorona.scale.setScalar(20);
      starGroup.add(starBody, starHalo, starCorona);
      scene.add(starGroup);

      // Selection golden targeting reticle + beam to sun
      const reticle = new THREE.Mesh(
        new THREE.RingGeometry(1.38, 1.48, 64),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(GOLD),
          transparent: true,
          opacity: 0.9,
          side: THREE.DoubleSide,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        }),
      );
      reticle.visible = false;
      scene.add(reticle);

      const beamGeometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(),
        new THREE.Vector3(),
      ]);
      const beam = new THREE.Line(
        beamGeometry,
        new THREE.LineBasicMaterial({
          color: new THREE.Color(GOLD),
          transparent: true,
          opacity: 0.32,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      beam.visible = false;
      scene.add(beam);

      const graphGroup = new THREE.Group();
      scene.add(graphGroup);

      let bodies: Body[] = [];
      let bodyById = new Map<string, Body>();
      let edgePairs: Array<{ from: string; to: string }> = [];
      let edgeLines: THREE.LineSegments | null = null;
      let selectedId: string | null = null;
      let hoveredId: string | null = null;
      let isPaused = false;
      let systemRadius = 22;
      let hasData = false;
      let lastFit = 0;
      let transition: { from: THREE.Vector3; to: THREE.Vector3; t: number } | null = null;

      const labels = new Map<string, HTMLDivElement>();
      const makeLabel = (text: string, isSun = false) => {
        const el = document.createElement("div");
        el.style.position = "absolute";
        el.style.left = "0";
        el.style.top = "0";
        el.style.pointerEvents = "none";
        el.style.whiteSpace = "nowrap";
        el.style.fontSize = isSun ? "11px" : "11px";
        el.style.fontWeight = isSun ? "600" : "500";
        el.style.letterSpacing = isSun ? "0.14em" : "0.01em";
        el.style.textTransform = isSun ? "uppercase" : "none";
        el.style.color = isSun ? "#ffd98c" : "rgba(226, 232, 240, 0.88)";
        el.style.textShadow = "0 1px 6px rgba(5, 7, 26, 0.95)";
        el.style.transition = "opacity 160ms ease";
        el.textContent = text;
        labelLayer.appendChild(el);
        return el;
      };

      const sunLabelEl = makeLabel("universe", true);

      function clearGraph() {
        for (const b of bodies) {
          graphGroup.remove(b.mesh, b.halo, b.ring);
          b.mesh.geometry.dispose();
          (b.mesh.material as THREE.Material).dispose();
          b.ring.geometry.dispose();
          (b.ring.material as THREE.Material).dispose();
          b.halo.material.dispose();
          if (b.saturnRing) {
            b.mesh.remove(b.saturnRing);
            b.saturnRing.geometry.dispose();
            (b.saturnRing.material as THREE.Material).dispose();
          }
        }
        if (edgeLines) {
          graphGroup.remove(edgeLines);
          edgeLines.geometry.dispose();
          (edgeLines.material as THREE.Material).dispose();
          edgeLines = null;
        }
        bodies = [];
        bodyById.clear();
        edgePairs = [];
        labels.forEach((el) => el.remove());
        labels.clear();
      }

      const FILL = 0.86;
      function fitDistance(dir: THREE.Vector3): number {
        const aspect = Math.max(0.25, camera.aspect);
        const tanHalf = Math.tan((camera.fov * Math.PI) / 360);
        const elevation = Math.abs(dir.clone().normalize().y);
        const halfW = systemRadius;
        const halfH = systemRadius * elevation + 1.8;
        const dist = Math.max(halfW / (FILL * tanHalf * aspect), halfH / (FILL * tanHalf));
        return THREE.MathUtils.clamp(dist, controls.minDistance, controls.maxDistance);
      }

      function refit(absolute: boolean) {
        const fit = fitDistance(camera.position);
        if (lastFit > 0 && !absolute) {
          const scaled = camera.position.length() * (fit / lastFit);
          camera.position.setLength(
            THREE.MathUtils.clamp(scaled, controls.minDistance, controls.maxDistance),
          );
        } else {
          camera.position.setLength(fit);
        }
        lastFit = fit;
      }

      function applyEmphasis() {
        const neighbors = new Set<string>();
        const focusId = hoveredId ?? selectedId;
        if (focusId) {
          neighbors.add(focusId);
          for (const ep of edgePairs) {
            if (ep.from === focusId) neighbors.add(ep.to);
            if (ep.to === focusId) neighbors.add(ep.from);
          }
        }

        for (const b of bodies) {
          const isSel = b.nodeId === selectedId;
          const isHov = b.nodeId === hoveredId;
          const isNeighbor = focusId ? neighbors.has(b.nodeId) : true;

          (b.ring.material as THREE.LineBasicMaterial).opacity = isSel
            ? 0.48
            : isHov
              ? 0.3
              : focusId && !isNeighbor
                ? 0.04
                : 0.11;
          (b.mesh.material as THREE.MeshStandardMaterial).emissiveIntensity = isSel
            ? 0.65
            : isHov
              ? 0.45
              : isNeighbor
                ? 0.24
                : 0.08;
          b.halo.material.opacity = isSel ? 0.65 : isHov ? 0.48 : isNeighbor ? 0.32 : 0.08;

          const lbl = labels.get(b.nodeId);
          if (lbl) {
            const important = b.node.degree >= 3 || bodies.length <= 24;
            const visible = isSel || isHov || (focusId ? isNeighbor : important);
            lbl.style.opacity = visible ? (isSel || isHov ? "1" : "0.82") : "0";
            lbl.style.color = isSel || isHov ? "#ffffff" : "rgba(226, 232, 240, 0.85)";
            lbl.style.fontWeight = isSel || isHov ? "600" : "500";
          }
        }
      }

      function setData(nextNodes: UniverseNode[], nextEdges: VisualGraphEdge[], sun: string) {
        clearGraph();
        sunLabelEl.textContent = sun;
        if (nextNodes.length === 0) return;

        // Sort nodes so hubs sit on tighter inner orbits and categories group into orbital bands
        const sorted = [...nextNodes].sort((a, b) => {
          if (b.degree !== a.degree) return b.degree - a.degree;
          if (a.type !== b.type) return a.type.localeCompare(b.type);
          return a.label.localeCompare(b.label);
        });

        const total = sorted.length;
        // Arrange into clean concentric orbital shells (6–10 planets per shell so rings never feel overcrowded)
        const shells = Math.max(3, Math.ceil(Math.sqrt(total) * 1.15));
        const sharedRingGeos = new Map<string, THREE.BufferGeometry>();

        sorted.forEach((node, idx) => {
          const shellIdx = Math.min(shells - 1, Math.floor((idx / Math.max(total, 1)) * shells));
          const ringRadius = 4.6 + shellIdx * (total > 80 ? 2.4 : 3.0) + ((idx % 3) - 1) * 0.42;
          const tilt = (((idx * 7) % 11) - 5) * 0.038;
          const angle = idx * 2.399963229728653; // golden angle around the orbit
          const planetRadius = Math.max(0.32, Math.min(0.85, 0.32 + Math.sqrt(node.degree) * 0.14));

          const color = new THREE.Color(node.color);
          const mesh = new THREE.Mesh(
            new THREE.SphereGeometry(1, 32, 24),
            new THREE.MeshStandardMaterial({
              color,
              emissive: color,
              emissiveIntensity: 0.24,
              roughness: 0.4,
              metalness: 0.18,
            }),
          );
          mesh.scale.setScalar(planetRadius);
          mesh.userData.nodeId = node.id;

          // Major hubs (degree >= 4) get an iconic subtle Saturn ring!
          let saturnRing: THREE.Mesh | undefined;
          if (node.degree >= 4) {
            saturnRing = new THREE.Mesh(
              new THREE.RingGeometry(1.38, 1.78, 48),
              new THREE.MeshBasicMaterial({
                color,
                transparent: true,
                opacity: 0.34,
                side: THREE.DoubleSide,
                depthWrite: false,
                blending: THREE.AdditiveBlending,
              }),
            );
            saturnRing.rotation.x = Math.PI * 0.42;
            mesh.add(saturnRing);
          }

          const halo = new THREE.Sprite(
            new THREE.SpriteMaterial({
              map: glowTexture(),
              color,
              transparent: true,
              opacity: 0.32,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
            }),
          );
          halo.scale.setScalar(planetRadius * 6.5);

          const ringKey = `${ringRadius.toFixed(1)}:${tilt.toFixed(2)}`;
          const rGeo = sharedRingGeos.get(ringKey) ?? ringGeometry(ringRadius, tilt);
          sharedRingGeos.set(ringKey, rGeo);
          const ring = new THREE.Line(
            rGeo.clone(),
            new THREE.LineBasicMaterial({
              color,
              transparent: true,
              opacity: 0.11,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
            }),
          );

          mesh.position.set(
            Math.cos(angle) * ringRadius,
            Math.sin(angle) * ringRadius * Math.sin(tilt),
            Math.sin(angle) * ringRadius,
          );
          halo.position.copy(mesh.position);

          graphGroup.add(ring, mesh, halo);

          const body: Body = {
            nodeId: node.id,
            node,
            ringRadius,
            tilt,
            planetRadius,
            mesh,
            halo,
            ring,
            saturnRing,
            speed: 0.042 / (1 + shellIdx * 0.38),
            angle,
          };
          bodies.push(body);
          bodyById.set(node.id, body);

          const text = node.label.length > 26 ? `${node.label.slice(0, 24)}…` : node.label;
          labels.set(node.id, makeLabel(text, false));
        });

        // Glowing constellation links between connected planets
        edgePairs = nextEdges
          .filter((e) => bodyById.has(e.source) && bodyById.has(e.target) && e.source !== e.target)
          .map((e) => ({ from: e.source, to: e.target }));

        if (edgePairs.length > 0) {
          const positions = new Float32Array(edgePairs.length * 6);
          const colors = new Float32Array(edgePairs.length * 6);
          edgePairs.forEach((ep, i) => {
            const a = bodyById.get(ep.from)!;
            const b = bodyById.get(ep.to)!;
            positions.set(
              [a.mesh.position.x, a.mesh.position.y, a.mesh.position.z, b.mesh.position.x, b.mesh.position.y, b.mesh.position.z],
              i * 6,
            );
            const c = new THREE.Color(a.node.color);
            colors[i * 6] = c.r;
            colors[i * 6 + 1] = c.g;
            colors[i * 6 + 2] = c.b;
            colors[i * 6 + 3] = c.r;
            colors[i * 6 + 4] = c.g;
            colors[i * 6 + 5] = c.b;
          });
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
          geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
          edgeLines = new THREE.LineSegments(
            geometry,
            new THREE.LineBasicMaterial({
              vertexColors: true,
              transparent: true,
              opacity: 0.28,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
            }),
          );
          graphGroup.add(edgeLines);
        }

        const firstData = !hasData;
        hasData = true;
        systemRadius = Math.max(10, ...bodies.map((b) => b.ringRadius + b.planetRadius * 3));
        applyEmphasis();
        refit(firstData);
      }

      // Raycasting & click/hover interaction
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      let downAt: { x: number; y: number } | null = null;

      function pick(event: PointerEvent): string | null {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, camera);
        const hits = raycaster.intersectObjects(bodies.map((b) => b.mesh), false);
        return hits.length > 0 ? (hits[0]!.object.userData.nodeId as string) : null;
      }

      let driftTimer: number | undefined;
      function resumeDrift(delay: number) {
        window.clearTimeout(driftTimer);
        driftTimer = window.setTimeout(() => {
          controls.autoRotate = !isPaused;
        }, delay);
      }

      const onPointerMove = (e: PointerEvent) => {
        const id = pick(e);
        if (id !== hoveredId) {
          hoveredId = id;
          renderer.domElement.style.cursor = id === null ? "grab" : "pointer";
          applyEmphasis();
          callbacksRef.current.onHover?.(id);
        }
      };

      const onPointerDown = (e: PointerEvent) => {
        downAt = { x: e.clientX, y: e.clientY };
        controls.autoRotate = false;
      };

      const onPointerUp = (e: PointerEvent) => {
        if (downAt) {
          const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
          if (moved < 6) {
            const id = pick(e);
            callbacksRef.current.onSelect(id);
          }
        }
        downAt = null;
        resumeDrift(4000);
      };

      const onPointerLeave = () => {
        if (hoveredId !== null) {
          hoveredId = null;
          applyEmphasis();
          callbacksRef.current.onHover?.(null);
        }
      };

      renderer.domElement.addEventListener("pointermove", onPointerMove);
      renderer.domElement.addEventListener("pointerdown", onPointerDown);
      renderer.domElement.addEventListener("pointerup", onPointerUp);
      renderer.domElement.addEventListener("pointerleave", onPointerLeave);

      controls.addEventListener("start", () => {
        controls.autoRotate = false;
        window.clearTimeout(driftTimer);
      });
      controls.addEventListener("end", () => resumeDrift(3500));

      const resize = () => {
        const w = Math.max(1, container.clientWidth);
        const h = Math.max(1, container.clientHeight);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        if (hasData) refit(false);
      };
      const ro = new ResizeObserver(resize);
      ro.observe(container);

      const projVec = new THREE.Vector3();
      const edgeVec = new THREE.Vector3();
      let lastTime = performance.now();
      let rafId = 0;

      const animate = (now: number) => {
        const dt = Math.min(0.05, (now - lastTime) / 1000);
        lastTime = now;

        // Smooth camera preset transition
        if (transition) {
          transition.t = Math.min(1, transition.t + dt * 2.4);
          const ease = 1 - Math.pow(1 - transition.t, 3);
          camera.position.lerpVectors(transition.from, transition.to, ease);
          if (transition.t >= 1) transition = null;
        }

        // Advance planets along tilted orbits
        if (!isPaused) {
          for (const b of bodies) {
            b.angle += b.speed * dt;
            b.mesh.position.set(
              Math.cos(b.angle) * b.ringRadius,
              Math.sin(b.angle) * b.ringRadius * Math.sin(b.tilt),
              Math.sin(b.angle) * b.ringRadius,
            );
            b.halo.position.copy(b.mesh.position);
          }
          if (edgeLines && edgePairs.length > 0) {
            const posAttr = edgeLines.geometry.getAttribute("position") as THREE.BufferAttribute;
            for (let i = 0; i < edgePairs.length; i++) {
              const ep = edgePairs[i]!;
              const a = bodyById.get(ep.from);
              const b = bodyById.get(ep.to);
              if (!a || !b) continue;
              posAttr.setXYZ(i * 2, a.mesh.position.x, a.mesh.position.y, a.mesh.position.z);
              posAttr.setXYZ(i * 2 + 1, b.mesh.position.x, b.mesh.position.y, b.mesh.position.z);
            }
            posAttr.needsUpdate = true;
          }
        }

        // Update selection reticle + golden beam to sun
        const selBody = selectedId ? bodyById.get(selectedId) ?? null : null;
        if (selBody) {
          reticle.visible = true;
          reticle.position.copy(selBody.mesh.position);
          reticle.scale.setScalar(selBody.planetRadius * 1.15);
          reticle.lookAt(camera.position);

          beam.visible = true;
          const bPos = beam.geometry.getAttribute("position") as THREE.BufferAttribute;
          bPos.setXYZ(0, 0, 0, 0);
          bPos.setXYZ(1, selBody.mesh.position.x, selBody.mesh.position.y, selBody.mesh.position.z);
          bPos.needsUpdate = true;
        } else {
          reticle.visible = false;
          beam.visible = false;
        }

        controls.update();
        renderer.render(scene, camera);

        // Project labels + live selected planet anchor into screen CSS pixels
        const W = container.clientWidth;
        const H = container.clientHeight;

        projVec.set(0, -1.65, 0).project(camera);
        sunLabelEl.style.transform = `translate3d(${(projVec.x * 0.5 + 0.5) * W}px, ${(-projVec.y * 0.5 + 0.5) * H}px, 0) translate(-50%, 0)`;

        for (const b of bodies) {
          const lbl = labels.get(b.nodeId);
          if (!lbl || lbl.style.opacity === "0") continue;
          projVec.copy(b.mesh.position);
          projVec.y -= b.planetRadius + 0.35;
          projVec.project(camera);
          if (projVec.z > 1) {
            lbl.style.visibility = "hidden";
          } else {
            lbl.style.visibility = "visible";
            const sx = (projVec.x * 0.5 + 0.5) * W;
            const sy = (-projVec.y * 0.5 + 0.5) * H;
            lbl.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, 4px)`;
          }
        }

        if (selBody && callbacksRef.current.onAnchor) {
          projVec.copy(selBody.mesh.position).project(camera);
          const sx = (projVec.x * 0.5 + 0.5) * W;
          const sy = (-projVec.y * 0.5 + 0.5) * H;
          edgeVec.copy(selBody.mesh.position);
          edgeVec.x += selBody.planetRadius;
          edgeVec.project(camera);
          const ex = (edgeVec.x * 0.5 + 0.5) * W;
          const radiusPx = Math.max(14, Math.abs(ex - sx));
          callbacksRef.current.onAnchor({
            nodeId: selBody.nodeId,
            x: sx,
            y: sy,
            radiusPx,
          });
        } else if (!selBody) {
          callbacksRef.current.onAnchor?.(null);
        }

        rafId = requestAnimationFrame(animate);
      };
      rafId = requestAnimationFrame(animate);

      engineRef.current = {
        setData,
        setSelected(id: string | null) {
          selectedId = id;
          applyEmphasis();
        },
        setPaused(p: boolean) {
          isPaused = p;
          controls.autoRotate = !p;
        },
        setView(preset: OrbitViewPreset) {
          const dir = new THREE.Vector3(...VIEW_VECTORS[preset]).normalize();
          const target = dir.multiplyScalar(fitDistance(dir));
          transition = { from: camera.position.clone(), to: target, t: 0 };
        },
        resetCamera() {
          controls.target.set(0, 0, 0);
          const dir = new THREE.Vector3(...VIEW_VECTORS.angle).normalize();
          const target = dir.multiplyScalar(fitDistance(dir));
          transition = { from: camera.position.clone(), to: target, t: 0 };
        },
        zoomBy(factor: number) {
          const nextLen = THREE.MathUtils.clamp(
            camera.position.length() / factor,
            controls.minDistance,
            controls.maxDistance,
          );
          camera.position.setLength(nextLen);
        },
        dispose() {
          cancelAnimationFrame(rafId);
          window.clearTimeout(driftTimer);
          ro.disconnect();
          renderer.domElement.removeEventListener("pointermove", onPointerMove);
          renderer.domElement.removeEventListener("pointerdown", onPointerDown);
          renderer.domElement.removeEventListener("pointerup", onPointerUp);
          renderer.domElement.removeEventListener("pointerleave", onPointerLeave);
          clearGraph();
          sunLabelEl.remove();
          controls.dispose();
          renderer.dispose();
          if (renderer.domElement.parentElement === container) {
            container.removeChild(renderer.domElement);
          }
        },
      };

      return () => {
        engineRef.current?.dispose();
        engineRef.current = null;
      };
    }, []);

    useEffect(() => {
      engineRef.current?.setData(nodes, edges, sunLabel);
    }, [nodes, edges, sunLabel]);

    useEffect(() => {
      engineRef.current?.setSelected(selectedNodeId);
    }, [selectedNodeId]);

    useEffect(() => {
      engineRef.current?.setPaused(paused);
    }, [paused]);

    return (
      <div className="relative h-full w-full overflow-hidden bg-[#05071a]">
        <div ref={containerRef} className="h-full w-full" />
        <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" />
      </div>
    );
  },
);
