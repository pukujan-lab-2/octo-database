import { useEffect, useImperativeHandle, useRef, forwardRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { VisualGraphEdge } from "@/lib/graph-layout";
import type { GalaxyCluster, UniverseNode } from "@/lib/graph-universe";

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
  galaxies: GalaxyCluster[];
  activeGalaxyId: string | null;
  selectedNodeId: string | null;
  pinnedNodeIds: Set<string>;
  paused: boolean;
  onSelectNode: (nodeId: string | null) => void;
  onEnterGalaxy: (galaxyId: string) => void;
  onAnchor?: (anchor: PlanetAnchor | null) => void;
}

const GOLD = "#FFC145";
const VIEW_VECTORS: Record<OrbitViewPreset, [number, number, number]> = {
  angle: [0, 18, 32],
  top: [0, 42, 0.01],
  edge: [0.01, 2.2, 36],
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
  g.addColorStop(0.14, "rgba(255,244,214,0.92)");
  g.addColorStop(0.35, "rgba(255,193,69,0.4)");
  g.addColorStop(0.65, "rgba(139,123,255,0.12)");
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

function ringGeometry(radius: number, tilt: number, segments = 128) {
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

interface GalaxySystem {
  galaxy: GalaxyCluster;
  center: THREE.Vector3;
  sunMesh: THREE.Mesh;
  sunHalo: THREE.Sprite;
  labelEl: HTMLDivElement;
}

interface Body {
  nodeId: string;
  node: UniverseNode;
  galaxyCenter: THREE.Vector3;
  ringRadius: number;
  tilt: number;
  planetRadius: number;
  mesh: THREE.Mesh;
  halo: THREE.Sprite;
  ring: THREE.Line;
  saturnRing?: THREE.Mesh;
  speed: number;
  angle: number;
  labelEl: HTMLDivElement;
}

export const OrbitSolarScene = forwardRef<OrbitSolarHandle, OrbitSolarSceneProps>(
  function OrbitSolarScene(
    {
      nodes,
      edges,
      galaxies,
      activeGalaxyId,
      selectedNodeId,
      pinnedNodeIds,
      paused,
      onSelectNode,
      onEnterGalaxy,
      onAnchor,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const labelLayerRef = useRef<HTMLDivElement | null>(null);

    const callbacksRef = useRef({ onSelectNode, onEnterGalaxy, onAnchor });
    callbacksRef.current = { onSelectNode, onEnterGalaxy, onAnchor };

    const engineRef = useRef<{
      setData: (
        n: UniverseNode[],
        e: VisualGraphEdge[],
        g: GalaxyCluster[],
        activeGalId: string | null,
      ) => void;
      setSelection: (id: string | null, pinned: Set<string>) => void;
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
      scene.fog = new THREE.FogExp2(0x05071a, 0.0042);

      const camera = new THREE.PerspectiveCamera(
        42,
        container.clientWidth / Math.max(1, container.clientHeight),
        0.1,
        650,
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
      controls.zoomSpeed = 0.78;
      controls.minDistance = 7;
      controls.maxDistance = 165;
      controls.maxPolarAngle = Math.PI * 0.92;
      controls.minPolarAngle = Math.PI * 0.04;
      controls.autoRotate = true;
      controls.autoRotateSpeed = 0.18;
      controls.target.set(0, 0, 0);

      // Ambient + subtle hemisphere light so planets in ALL galaxies are nicely shaded
      scene.add(new THREE.AmbientLight(0x7c8bd6, 0.9));
      scene.add(new THREE.DirectionalLight(0xffe7b3, 1.35));

      const farStars = buildStarfield(2400, 140, 320, 1.6, 0.75);
      const midStars = buildStarfield(900, 75, 160, 2.2, 0.58);
      scene.add(farStars, midStars);

      for (const [color, pos, scale, opacity] of [
        ["#8b7bff", [-90, 28, -130], 170, 0.09],
        ["#4fd8e8", [100, -22, -140], 150, 0.07],
        ["#ff6f9c", [45, 65, 150], 130, 0.05],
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

      // Selection golden targeting reticle + beam to its galaxy sun
      const reticle = new THREE.Mesh(
        new THREE.RingGeometry(1.42, 1.54, 64),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(GOLD),
          transparent: true,
          opacity: 0.92,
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
          opacity: 0.36,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      beam.visible = false;
      scene.add(beam);

      const graphGroup = new THREE.Group();
      scene.add(graphGroup);

      let galaxySystems: GalaxySystem[] = [];
      let bodies: Body[] = [];
      let bodyById = new Map<string, Body>();
      let edgePairs: Array<{ from: string; to: string; label: string; crossGalaxy: boolean }> = [];
      let edgeLines: THREE.LineSegments | null = null;
      const edgeLabelPool: HTMLDivElement[] = [];
      const MAX_EDGE_LABELS = 10;
      let selectedId: string | null = null;
      let pinnedIds = new Set<string>();
      let hoveredId: string | null = null;
      let hoveredGalaxyId: string | null = null;
      let isPaused = false;
      let systemRadius = 26;
      let transition: { from: THREE.Vector3; to: THREE.Vector3; t: number } | null = null;

      for (let i = 0; i < MAX_EDGE_LABELS; i++) {
        const el = document.createElement("div");
        el.style.position = "absolute";
        el.style.left = "0";
        el.style.top = "0";
        el.style.pointerEvents = "none";
        el.style.whiteSpace = "nowrap";
        el.style.fontSize = "10px";
        el.style.fontWeight = "600";
        el.style.padding = "1px 6px";
        el.style.borderRadius = "999px";
        el.style.background = "rgba(8, 13, 34, 0.85)";
        el.style.border = "1px solid rgba(165, 195, 255, 0.35)";
        el.style.color = "#cbd5ff";
        el.style.opacity = "0";
        labelLayer.appendChild(el);
        edgeLabelPool.push(el);
      }

      function makeLabel(text: string, variant: "planet" | "galaxy") {
        const el = document.createElement("div");
        el.style.position = "absolute";
        el.style.left = "0";
        el.style.top = "0";
        el.style.pointerEvents = "none";
        el.style.whiteSpace = "nowrap";
        if (variant === "galaxy") {
          el.style.fontSize = "11px";
          el.style.fontWeight = "700";
          el.style.letterSpacing = "0.1em";
          el.style.textTransform = "uppercase";
          el.style.padding = "2px 8px";
          el.style.borderRadius = "999px";
          el.style.background = "rgba(8, 12, 32, 0.78)";
          el.style.border = "1px solid rgba(255, 193, 69, 0.35)";
          el.style.color = "#ffe19c";
          el.style.textShadow = "0 1px 4px rgba(0,0,0,0.9)";
        } else {
          el.style.fontSize = "11px";
          el.style.fontWeight = "500";
          el.style.color = "rgba(226, 232, 240, 0.9)";
          el.style.textShadow = "0 1px 6px rgba(5, 7, 26, 0.98)";
        }
        el.textContent = text;
        labelLayer.appendChild(el);
        return el;
      }

      function clearGraph() {
        for (const gs of galaxySystems) {
          graphGroup.remove(gs.sunMesh, gs.sunHalo);
          gs.sunMesh.geometry.dispose();
          (gs.sunMesh.material as THREE.Material).dispose();
          gs.sunHalo.material.dispose();
          gs.labelEl.remove();
        }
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
          b.labelEl.remove();
        }
        if (edgeLines) {
          graphGroup.remove(edgeLines);
          edgeLines.geometry.dispose();
          (edgeLines.material as THREE.Material).dispose();
          edgeLines = null;
        }
        galaxySystems = [];
        bodies = [];
        bodyById.clear();
        edgePairs = [];
      }

      function fitDistance(dir: THREE.Vector3): number {
        const aspect = Math.max(0.3, camera.aspect);
        const tanHalf = Math.tan((camera.fov * Math.PI) / 360);
        const elevation = Math.abs(dir.clone().normalize().y);
        const halfW = systemRadius;
        const halfH = systemRadius * elevation + 2.5;
        const dist = Math.max(halfW / (0.84 * tanHalf * aspect), halfH / (0.84 * tanHalf));
        return THREE.MathUtils.clamp(dist, controls.minDistance, controls.maxDistance);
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
        for (const pid of pinnedIds) neighbors.add(pid);

        for (const b of bodies) {
          const isSel = b.nodeId === selectedId;
          const isPinned = pinnedIds.has(b.nodeId);
          const isHov = b.nodeId === hoveredId;
          const isNeighbor = focusId ? neighbors.has(b.nodeId) : true;

          (b.ring.material as THREE.LineBasicMaterial).opacity = isSel || isPinned
            ? 0.45
            : isHov
              ? 0.28
              : focusId && !isNeighbor
                ? 0.03
                : 0.1;
          (b.mesh.material as THREE.MeshStandardMaterial).emissiveIntensity = isSel || isPinned
            ? 0.72
            : isHov
              ? 0.48
              : isNeighbor
                ? 0.28
                : 0.08;
          b.halo.material.opacity = isSel || isPinned ? 0.68 : isHov ? 0.48 : isNeighbor ? 0.34 : 0.08;
        }
      }

      function setData(
        nextNodes: UniverseNode[],
        nextEdges: VisualGraphEdge[],
        nextGalaxies: GalaxyCluster[],
        activeGalId: string | null,
      ) {
        clearGraph();
        if (nextNodes.length === 0) return;

        // If user entered ONE specific galaxy, only render that galaxy centered at (0,0,0)
        // with airy, spacious orbits! Otherwise render SEPARATE galaxies spaced cleanly apart!
        const visibleGalaxies = activeGalId
          ? nextGalaxies.filter((g) => g.id === activeGalId)
          : nextGalaxies;

        const visibleGalaxySet = new Set(visibleGalaxies.map((g) => g.id));
        const visibleNodes = activeGalId
          ? nextNodes.filter((n) => visibleGalaxySet.has(n.galaxyId))
          : nextNodes;

        const galaxyCenters = new Map<string, THREE.Vector3>();
        const galCount = visibleGalaxies.length;

        // Compute clean, well-separated 3D galaxy centers
        let maxExtent = 12;
        visibleGalaxies.forEach((g, gIdx) => {
          const members = visibleNodes
            .filter((n) => n.galaxyId === g.id)
            .sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label));

          const singleMode = Boolean(activeGalId) || galCount === 1;
          const shells = Math.max(2, Math.ceil(Math.sqrt(members.length) * (singleMode ? 1.15 : 0.95)));
          const ringStep = singleMode ? 2.8 : 1.75;
          const baseRadius = singleMode ? 3.8 : 2.6;
          const galaxyOuterR = baseRadius + shells * ringStep;

          let cx = 0;
          let cy = 0;
          let cz = 0;
          if (!singleMode) {
            // Place galaxies in a clean spacious 3D ring/spiral around the universe
            const ringOrbit = galCount <= 4 ? 22 : 28 + Math.sqrt(galCount) * 6;
            const theta = (gIdx / galCount) * Math.PI * 2;
            cx = Math.cos(theta) * ringOrbit;
            cz = Math.sin(theta) * ringOrbit;
            cy = ((gIdx % 3) - 1) * 4.5;
          }
          const center = new THREE.Vector3(cx, cy, cz);
          galaxyCenters.set(g.id, center);
          maxExtent = Math.max(maxExtent, center.length() + galaxyOuterR + 3);

          // Each galaxy gets its OWN glowing sun!
          const sunColor = new THREE.Color(singleMode ? "#ffe6a8" : g.color);
          const sunMesh = new THREE.Mesh(
            new THREE.SphereGeometry(singleMode ? 1.15 : 0.95, 36, 24),
            new THREE.MeshBasicMaterial({ color: sunColor }),
          );
          sunMesh.position.copy(center);
          sunMesh.userData.galaxyId = g.id;

          const sunHalo = new THREE.Sprite(
            new THREE.SpriteMaterial({
              map: glowTexture(),
              color: new THREE.Color(singleMode ? GOLD : g.color),
              transparent: true,
              opacity: singleMode ? 0.85 : 0.7,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
            }),
          );
          sunHalo.position.copy(center);
          sunHalo.scale.setScalar(singleMode ? 8.5 : 6.8);

          graphGroup.add(sunMesh, sunHalo);
          const galTitle = singleMode
            ? `${g.name} (${members.length})`
            : `${g.name} · ${members.length}`;
          galaxySystems.push({
            galaxy: g,
            center,
            sunMesh,
            sunHalo,
            labelEl: makeLabel(galTitle, "galaxy"),
          });

          // Place planets in this galaxy on clean airy orbital rings around THIS galaxy's sun
          members.forEach((node, idx) => {
            const shellIdx = Math.min(shells - 1, Math.floor((idx / Math.max(members.length, 1)) * shells));
            const ringRadius = baseRadius + shellIdx * ringStep + ((idx % 2) - 0.5) * 0.35;
            const tilt = (((idx * 7) % 9) - 4) * 0.036;
            const angle = idx * 2.399963229728653;
            const planetRadius = Math.max(
              singleMode ? 0.36 : 0.28,
              Math.min(0.82, (singleMode ? 0.36 : 0.28) + Math.sqrt(node.degree) * 0.12),
            );

            const color = new THREE.Color(node.color);
            const mesh = new THREE.Mesh(
              new THREE.SphereGeometry(1, 28, 20),
              new THREE.MeshStandardMaterial({
                color,
                emissive: color,
                emissiveIntensity: 0.28,
                roughness: 0.38,
                metalness: 0.18,
              }),
            );
            mesh.scale.setScalar(planetRadius);
            mesh.userData.nodeId = node.id;

            let saturnRing: THREE.Mesh | undefined;
            if (node.degree >= 4) {
              saturnRing = new THREE.Mesh(
                new THREE.RingGeometry(1.38, 1.75, 40),
                new THREE.MeshBasicMaterial({
                  color,
                  transparent: true,
                  opacity: 0.35,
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
                opacity: 0.34,
                depthWrite: false,
                blending: THREE.AdditiveBlending,
              }),
            );
            halo.scale.setScalar(planetRadius * 6.2);

            const ring = new THREE.Line(
              ringGeometry(ringRadius, tilt),
              new THREE.LineBasicMaterial({
                color,
                transparent: true,
                opacity: singleMode ? 0.13 : 0.08,
                depthWrite: false,
                blending: THREE.AdditiveBlending,
              }),
            );
            ring.position.copy(center);

            mesh.position.set(
              center.x + Math.cos(angle) * ringRadius,
              center.y + Math.sin(angle) * ringRadius * Math.sin(tilt),
              center.z + Math.sin(angle) * ringRadius,
            );
            halo.position.copy(mesh.position);

            graphGroup.add(ring, mesh, halo);

            const text = node.label.length > 24 ? `${node.label.slice(0, 22)}…` : node.label;
            const body: Body = {
              nodeId: node.id,
              node,
              galaxyCenter: center,
              ringRadius,
              tilt,
              planetRadius,
              mesh,
              halo,
              ring,
              saturnRing,
              speed: 0.036 / (1 + shellIdx * 0.35),
              angle,
              labelEl: makeLabel(text, "planet"),
            };
            bodies.push(body);
            bodyById.set(node.id, body);
          });
        });

        // Glowing constellation threads (brighter gold for inter-galaxy bridges!)
        edgePairs = nextEdges
          .filter((e) => bodyById.has(e.source) && bodyById.has(e.target) && e.source !== e.target)
          .map((e) => {
            const a = bodyById.get(e.source)!;
            const b = bodyById.get(e.target)!;
            return {
              from: e.source,
              to: e.target,
              label: e.label.replace(/_/g, " ").toLowerCase(),
              crossGalaxy: a.node.galaxyId !== b.node.galaxyId,
            };
          });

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
            const c = ep.crossGalaxy ? new THREE.Color(GOLD) : new THREE.Color(a.node.color);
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
              opacity: 0.3,
              depthWrite: false,
              blending: THREE.AdditiveBlending,
            }),
          );
          graphGroup.add(edgeLines);
        }

        systemRadius = maxExtent;
        controls.target.set(0, 0, 0);
        const dir = new THREE.Vector3(...VIEW_VECTORS.angle).normalize();
        const targetPos = dir.multiplyScalar(fitDistance(dir));
        transition = { from: camera.position.clone(), to: targetPos, t: 0 };
        applyEmphasis();
      }

      // Raycasting for planets AND galaxy suns
      const raycaster = new THREE.Raycaster();
      const pointer = new THREE.Vector2();
      let downAt: { x: number; y: number } | null = null;

      function pick(event: PointerEvent): { kind: "node" | "galaxy"; id: string } | null {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, camera);

        const planetHits = raycaster.intersectObjects(bodies.map((b) => b.mesh), false);
        if (planetHits.length > 0) {
          return { kind: "node", id: planetHits[0]!.object.userData.nodeId as string };
        }
        const sunHits = raycaster.intersectObjects(galaxySystems.map((g) => g.sunMesh), false);
        if (sunHits.length > 0) {
          return { kind: "galaxy", id: sunHits[0]!.object.userData.galaxyId as string };
        }
        return null;
      }

      let driftTimer: number | undefined;
      function resumeDrift(delay: number) {
        window.clearTimeout(driftTimer);
        driftTimer = window.setTimeout(() => {
          controls.autoRotate = !isPaused;
        }, delay);
      }

      const onPointerMove = (e: PointerEvent) => {
        const hit = pick(e);
        const nextNode = hit?.kind === "node" ? hit.id : null;
        const nextGal = hit?.kind === "galaxy" ? hit.id : null;
        if (nextNode !== hoveredId || nextGal !== hoveredGalaxyId) {
          hoveredId = nextNode;
          hoveredGalaxyId = nextGal;
          renderer.domElement.style.cursor = hit ? "pointer" : "grab";
          applyEmphasis();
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
            const hit = pick(e);
            if (hit?.kind === "galaxy") {
              callbacksRef.current.onEnterGalaxy(hit.id);
            } else if (hit?.kind === "node") {
              callbacksRef.current.onSelectNode(hit.id);
            } else {
              callbacksRef.current.onSelectNode(null);
            }
          }
        }
        downAt = null;
        resumeDrift(4000);
      };

      renderer.domElement.addEventListener("pointermove", onPointerMove);
      renderer.domElement.addEventListener("pointerdown", onPointerDown);
      renderer.domElement.addEventListener("pointerup", onPointerUp);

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

        if (transition) {
          transition.t = Math.min(1, transition.t + dt * 2.4);
          const ease = 1 - Math.pow(1 - transition.t, 3);
          camera.position.lerpVectors(transition.from, transition.to, ease);
          if (transition.t >= 1) transition = null;
        }

        if (!isPaused) {
          for (const b of bodies) {
            b.angle += b.speed * dt;
            b.mesh.position.set(
              b.galaxyCenter.x + Math.cos(b.angle) * b.ringRadius,
              b.galaxyCenter.y + Math.sin(b.angle) * b.ringRadius * Math.sin(b.tilt),
              b.galaxyCenter.z + Math.sin(b.angle) * b.ringRadius,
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

        const selBody = selectedId ? bodyById.get(selectedId) ?? null : null;
        if (selBody) {
          reticle.visible = true;
          reticle.position.copy(selBody.mesh.position);
          reticle.scale.setScalar(selBody.planetRadius * 1.2);
          reticle.lookAt(camera.position);

          beam.visible = true;
          const bPos = beam.geometry.getAttribute("position") as THREE.BufferAttribute;
          bPos.setXYZ(0, selBody.galaxyCenter.x, selBody.galaxyCenter.y, selBody.galaxyCenter.z);
          bPos.setXYZ(1, selBody.mesh.position.x, selBody.mesh.position.y, selBody.mesh.position.z);
          bPos.needsUpdate = true;
        } else {
          reticle.visible = false;
          beam.visible = false;
        }

        controls.update();
        renderer.render(scene, camera);

        // Screen-space collision-free labels for EVERY galaxy AND planet (including outer planets!)
        const W = container.clientWidth;
        const H = container.clientHeight;
        const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

        const tryPlaceBox = (sx: number, sy: number, w: number, h: number, force: boolean) => {
          const box = { x1: sx - w / 2, y1: sy, x2: sx + w / 2, y2: sy + h };
          if (!force) {
            if (box.x1 < 6 || box.x2 > W - 6 || box.y1 < 6 || box.y2 > H - 28) return false;
            for (const o of occupied) {
              if (!(box.x2 < o.x1 || box.x1 > o.x2 || box.y2 < o.y1 || box.y1 > o.y2)) return false;
            }
          }
          occupied.push(box);
          return true;
        };

        // 1. Place Galaxy Title Pills first
        for (const gs of galaxySystems) {
          projVec.copy(gs.center);
          projVec.y += 2.2;
          projVec.project(camera);
          if (projVec.z > 1) {
            gs.labelEl.style.opacity = "0";
            continue;
          }
          const sx = (projVec.x * 0.5 + 0.5) * W;
          const sy = (-projVec.y * 0.5 + 0.5) * H;
          tryPlaceBox(sx, sy - 14, gs.labelEl.offsetWidth || 130, 22, true);
          gs.labelEl.style.opacity = "1";
          gs.labelEl.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -100%)`;
        }

        // 2. Place Planet Labels (priority: selected/hovered/pinned -> closest & outer spread -> never overlapping!)
        const prioritized = [...bodies].sort((a, b) => {
          const pa = a.nodeId === selectedId || a.nodeId === hoveredId || pinnedIds.has(a.nodeId) ? 2 : 0;
          const pb = b.nodeId === selectedId || b.nodeId === hoveredId || pinnedIds.has(b.nodeId) ? 2 : 0;
          if (pa !== pb) return pb - pa;
          return b.node.degree - a.node.degree;
        });

        for (const b of prioritized) {
          const mustShow = b.nodeId === selectedId || b.nodeId === hoveredId || pinnedIds.has(b.nodeId);
          projVec.copy(b.mesh.position);
          projVec.y -= b.planetRadius + 0.25;
          projVec.project(camera);
          if (projVec.z > 1) {
            b.labelEl.style.opacity = "0";
            continue;
          }
          const sx = (projVec.x * 0.5 + 0.5) * W;
          const sy = (-projVec.y * 0.5 + 0.5) * H;
          const estW = Math.min(155, b.labelEl.textContent!.length * 6.5 + 14);

          if (tryPlaceBox(sx, sy + 4, estW, 18, mustShow)) {
            b.labelEl.style.opacity = mustShow ? "1" : "0.86";
            b.labelEl.style.color = mustShow ? "#ffffff" : "rgba(226, 232, 240, 0.88)";
            b.labelEl.style.fontWeight = mustShow ? "600" : "500";
            b.labelEl.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, 4px)`;
          } else {
            b.labelEl.style.opacity = "0";
          }
        }

        // 3. Project crisp relationship labels on highlighted threads of selected planet
        let usedEdgeLabels = 0;
        if (selBody) {
          for (const ep of edgePairs) {
            if (usedEdgeLabels >= MAX_EDGE_LABELS) break;
            if (ep.from !== selBody.nodeId && ep.to !== selBody.nodeId) continue;
            const a = bodyById.get(ep.from);
            const b = bodyById.get(ep.to);
            if (!a || !b) continue;
            projVec.copy(a.mesh.position).add(b.mesh.position).multiplyScalar(0.5);
            projVec.project(camera);
            if (projVec.z > 1) continue;
            const sx = (projVec.x * 0.5 + 0.5) * W;
            const sy = (-projVec.y * 0.5 + 0.5) * H;
            const estW = Math.min(120, ep.label.length * 6 + 14);
            if (tryPlaceBox(sx, sy - 8, estW, 16, false)) {
              const el = edgeLabelPool[usedEdgeLabels++]!;
              el.textContent = ep.label;
              el.style.opacity = "0.95";
              el.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -50%)`;
            }
          }
        }
        for (let i = usedEdgeLabels; i < MAX_EDGE_LABELS; i++) {
          edgeLabelPool[i]!.style.opacity = "0";
        }

        // 4. Publish live screen anchor for floating PlanetCard
        if (selBody && callbacksRef.current.onAnchor) {
          projVec.copy(selBody.mesh.position).project(camera);
          const sx = (projVec.x * 0.5 + 0.5) * W;
          const sy = (-projVec.y * 0.5 + 0.5) * H;
          edgeVec.copy(selBody.mesh.position);
          edgeVec.x += selBody.planetRadius;
          edgeVec.project(camera);
          const ex = (edgeVec.x * 0.5 + 0.5) * W;
          const radiusPx = Math.max(14, Math.abs(ex - sx));
          callbacksRef.current.onAnchor({ nodeId: selBody.nodeId, x: sx, y: sy, radiusPx });
        } else if (!selBody) {
          callbacksRef.current.onAnchor?.(null);
        }

        rafId = requestAnimationFrame(animate);
      };
      rafId = requestAnimationFrame(animate);

      engineRef.current = {
        setData,
        setSelection(id: string | null, pinned: Set<string>) {
          selectedId = id;
          pinnedIds = pinned;
          applyEmphasis();
        },
        setPaused(p: boolean) {
          isPaused = p;
          controls.autoRotate = !p;
        },
        setView(preset: OrbitViewPreset) {
          const dir = new THREE.Vector3(...VIEW_VECTORS[preset]).normalize();
          transition = { from: camera.position.clone(), to: dir.multiplyScalar(fitDistance(dir)), t: 0 };
        },
        resetCamera() {
          controls.target.set(0, 0, 0);
          const dir = new THREE.Vector3(...VIEW_VECTORS.angle).normalize();
          transition = { from: camera.position.clone(), to: dir.multiplyScalar(fitDistance(dir)), t: 0 };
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
          clearGraph();
          edgeLabelPool.forEach((el) => el.remove());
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
      engineRef.current?.setData(nodes, edges, galaxies, activeGalaxyId);
    }, [nodes, edges, galaxies, activeGalaxyId]);

    useEffect(() => {
      engineRef.current?.setSelection(selectedNodeId, pinnedNodeIds);
    }, [selectedNodeId, pinnedNodeIds]);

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
