import { useEffect, useRef, useState } from "preact/hooks";

type RenderMode = "pbr" | "wireframe" | "clusters";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Build an icosahedron (12 vertices, 20 faces) for real-time 3D viewport projection. */
function createIcosahedron(): { verts: Vec3[]; faces: [number, number, number][] } {
  const phi = (1 + Math.sqrt(5)) / 2;
  const raw: [number, number, number][] = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1],
  ];
  const verts = raw.map(([x, y, z]) => {
    const l = Math.hypot(x, y, z);
    return { x: x / l, y: y / l, z: z / l };
  });
  const faces: [number, number, number][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  return { verts, faces };
}

const MESH = createIcosahedron();

function rotXY(v: Vec3, rx: number, ry: number): Vec3 {
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x1 = v.x * cy - v.z * sy;
  const z1 = v.x * sy + v.z * cy;
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const y2 = v.y * cx - z1 * sx;
  const z2 = v.y * sx + z1 * cx;
  return { x: x1, y: y2, z: z2 };
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / l, y: v.y / l, z: v.z / l };
}

function project(v: Vec3, fov: number, cx: number, cy: number): { x: number; y: number; scale: number } {
  const camZ = 4.6;
  const scale = fov / (camZ - v.z);
  return { x: cx + v.x * scale, y: cy - v.y * scale, scale };
}

/**
 * Interactive WebGPU-styled viewport preview matching the Radian Editor's
 * obsidian canvas, Z=0 Red/Green perspective grid, clustered light heat,
 * and amber/emerald/info lighting palette.
 */
export function OpticsCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<RenderMode>("pbr");
  const modeRef = useRef<RenderMode>(mode);
  modeRef.current = mode;

  const [fps, setFps] = useState(60);
  const [activeClusters, setActiveClusters] = useState(48);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    let yaw = 0.65;
    let pitch = 0.28;
    let targetYawVel = 0.0042;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let pointerX = 0;
    let pointerY = 0;

    const onPointerDown = (e: PointerEvent) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointerX = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      pointerY = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
      if (dragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        yaw += dx * 0.0085;
        pitch = Math.max(-1.05, Math.min(1.05, pitch + dy * 0.007));
        targetYawVel = dx * 0.0005;
      }
    };
    const onPointerUp = () => {
      dragging = false;
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);

    let raf = 0;
    let frames = 0;
    let lastFpsStamp = performance.now();

    // 4 orbiting lights tuned to the Radian editor palette (Amber, Soft Gold, Emerald, Info Blue)
    const lights = [
      { radius: 2.05, speed: 0.9, phase: 0.2, elev: 0.55, color: [229, 163, 64] as const },
      { radius: 2.25, speed: -0.68, phase: 2.2, elev: -0.35, color: [61, 214, 140] as const },
      { radius: 1.85, speed: 1.25, phase: 4.1, elev: 0.2, color: [92, 158, 248] as const },
      { radius: 2.4, speed: -0.45, phase: 5.0, elev: 0.72, color: [243, 193, 112] as const },
    ];

    const draw = (now: number) => {
      const t = now * 0.001;
      frames++;
      if (now - lastFpsStamp > 500) {
        setFps(Math.min(144, Math.max(30, Math.round((frames * 1000) / (now - lastFpsStamp)))));
        frames = 0;
        lastFpsStamp = now;
      }

      if (!dragging) {
        yaw += targetYawVel;
        targetYawVel += (0.004 - targetYawVel) * 0.03;
      }

      ctx.clearRect(0, 0, width, height);
      const cx = width * 0.5;
      const cy = height * 0.5;
      const fov = Math.min(width, height) * 0.88;
      const curMode = modeRef.current;

      // Editor viewport obsidian backdrop
      ctx.fillStyle = "#0b0c10";
      ctx.fillRect(0, 0, width, height);

      // Authentic Radian Editor Z=0 perspective ground grid + Red X / Green Y axes
      ctx.save();
      const gridY = -1.32;
      for (let i = -7; i <= 7; i++) {
        const p1 = project(rotXY({ x: i * 0.48, y: gridY, z: -3.2 }, 0.22, yaw * 0.28), fov, cx, cy);
        const p2 = project(rotXY({ x: i * 0.48, y: gridY, z: 2.2 }, 0.22, yaw * 0.28), fov, cx, cy);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = i === 0 ? "rgba(84, 201, 115, 0.52)" : "rgba(255, 255, 255, 0.045)";
        ctx.lineWidth = i === 0 ? 1.4 : 1;
        ctx.stroke();

        const q1 = project(rotXY({ x: -3.3, y: gridY, z: i * 0.42 }, 0.22, yaw * 0.28), fov, cx, cy);
        const q2 = project(rotXY({ x: 3.3, y: gridY, z: i * 0.42 }, 0.22, yaw * 0.28), fov, cx, cy);
        ctx.beginPath();
        ctx.moveTo(q1.x, q1.y);
        ctx.lineTo(q2.x, q2.y);
        ctx.strokeStyle = i === 0 ? "rgba(238, 93, 93, 0.55)" : "rgba(255, 255, 255, 0.045)";
        ctx.lineWidth = i === 0 ? 1.4 : 1;
        ctx.stroke();
      }
      ctx.restore();

      // Compute orbiting lights in view space
      const lights3d = lights.map((l) => {
        const ang = t * l.speed + l.phase;
        const p = {
          x: Math.cos(ang) * l.radius,
          y: Math.sin(ang * 0.7) * 0.75 + l.elev,
          z: Math.sin(ang) * l.radius,
        };
        const screen = project(p, fov, cx, cy);
        return { pos: p, screen, color: l.color };
      });

      // Clustered 16x9 Frustum Grid overlay (Amber/Emerald heat in Cluster mode)
      const cols = 16;
      const rows = 9;
      const cellW = width / cols;
      const cellH = height / rows;
      let litCount = 0;

      if (curMode === "clusters") {
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const x = c * cellW;
            const y = r * cellH;
            const mx = x + cellW * 0.5;
            const my = y + cellH * 0.5;
            let heat = 0;
            for (const l of lights3d) {
              const d = Math.hypot(mx - l.screen.x, my - l.screen.y);
              if (d < 138) heat += (1 - d / 138) * 1.15;
            }
            if (heat > 0.14) {
              litCount++;
              const alpha = Math.min(0.42, heat * 0.24);
              ctx.fillStyle =
                heat > 1.05
                  ? `rgba(229, 163, 64, ${alpha})`
                  : `rgba(61, 214, 140, ${alpha * 0.85})`;
              ctx.fillRect(x + 1, y + 1, cellW - 2, cellH - 2);
            }
            ctx.strokeStyle = "rgba(255, 255, 255, 0.065)";
            ctx.lineWidth = 1;
            ctx.strokeRect(x, y, cellW, cellH);
          }
        }
        if (frames === 1) setActiveClusters(litCount * 3);
      }

      // Subtle warm amber & slate radial core aura behind crystal
      const bgGlow = ctx.createRadialGradient(cx, cy, 12, cx, cy, Math.min(width, height) * 0.44);
      bgGlow.addColorStop(0, "rgba(229, 163, 64, 0.11)");
      bgGlow.addColorStop(0.55, "rgba(92, 158, 248, 0.05)");
      bgGlow.addColorStop(1, "rgba(11, 12, 16, 0)");
      ctx.fillStyle = bgGlow;
      ctx.fillRect(0, 0, width, height);

      // Subtle optical refraction rays in PBR mode (amber / white / info blue dispersion)
      if (curMode === "pbr") {
        const rayAngle = Math.atan2(pointerY, pointerX || 0.01);
        const dispersion = [
          { off: -0.08, color: "rgba(229, 163, 64, 0.22)" },
          { off: 0.0, color: "rgba(234, 236, 242, 0.12)" },
          { off: 0.08, color: "rgba(92, 158, 248, 0.2)" },
        ];
        for (const d of dispersion) {
          const a = rayAngle + d.off + Math.sin(t * 0.6) * 0.07;
          const grad = ctx.createLinearGradient(
            cx - Math.cos(a) * 165,
            cy - Math.sin(a) * 165,
            cx + Math.cos(a) * 205,
            cy + Math.sin(a) * 205,
          );
          grad.addColorStop(0, "transparent");
          grad.addColorStop(0.5, d.color);
          grad.addColorStop(1, "transparent");
          ctx.strokeStyle = grad;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.moveTo(cx - Math.cos(a) * 165, cy - Math.sin(a) * 165);
          ctx.lineTo(cx + Math.cos(a) * 205, cy + Math.sin(a) * 205);
          ctx.stroke();
        }
      }

      // Draw orbiting lights behind crystal
      for (const l of lights3d) {
        if (l.pos.z >= 0) continue;
        const glow = ctx.createRadialGradient(l.screen.x, l.screen.y, 1, l.screen.x, l.screen.y, 32);
        glow.addColorStop(0, `rgba(${l.color[0]},${l.color[1]},${l.color[2]},0.85)`);
        glow.addColorStop(1, `rgba(${l.color[0]},${l.color[1]},${l.color[2]},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(l.screen.x, l.screen.y, 32, 0, Math.PI * 2);
        ctx.fill();
      }

      // Transform faceted crystal mesh
      const outerRadius = 1.24;
      const worldVerts = MESH.verts.map((v, idx) => {
        const pulse = 1 + Math.sin(t * 1.5 + idx * 0.85) * 0.03;
        return rotXY(
          { x: v.x * outerRadius * pulse, y: v.y * outerRadius * pulse, z: v.z * outerRadius * pulse },
          pitch,
          yaw,
        );
      });

      const sweepX = cx + Math.sin(t * 0.55) * (width * 0.22) + pointerX * 42;

      const tris = MESH.faces.map(([i0, i1, i2]) => {
        const a = worldVerts[i0];
        const b = worldVerts[i1];
        const c = worldVerts[i2];
        const n = normalize(cross(sub(b, a), sub(c, a)));
        const center: Vec3 = {
          x: (a.x + b.x + c.x) / 3,
          y: (a.y + b.y + c.y) / 3,
          z: (a.z + b.z + c.z) / 3,
        };
        const sa = project(a, fov, cx, cy);
        const sb = project(b, fov, cx, cy);
        const sc = project(c, fov, cx, cy);
        const scenter = project(center, fov, cx, cy);
        const viewDir = normalize({ x: -center.x, y: -center.y, z: 4.6 - center.z });
        const facing = dot(n, viewDir);
        return { a, b, c, n, center, sa, sb, sc, scenter, facing, depth: center.z };
      });

      tris.sort((u, v) => u.depth - v.depth);

      for (const tri of tris) {
        if (tri.facing <= 0) {
          if (curMode === "wireframe") {
            ctx.beginPath();
            ctx.moveTo(tri.sa.x, tri.sa.y);
            ctx.lineTo(tri.sb.x, tri.sb.y);
            ctx.lineTo(tri.sc.x, tri.sc.y);
            ctx.closePath();
            ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
            ctx.lineWidth = 0.8;
            ctx.stroke();
          }
          continue;
        }

        ctx.beginPath();
        ctx.moveTo(tri.sa.x, tri.sa.y);
        ctx.lineTo(tri.sb.x, tri.sb.y);
        ctx.lineTo(tri.sc.x, tri.sc.y);
        ctx.closePath();

        if (curMode === "wireframe") {
          // MRT encoded normal vectors
          const nr = Math.round((tri.n.x * 0.5 + 0.5) * 210 + 30);
          const ng = Math.round((tri.n.y * 0.5 + 0.5) * 210 + 30);
          const nb = Math.round((tri.n.z * 0.5 + 0.5) * 235 + 20);
          ctx.fillStyle = `rgba(${nr}, ${ng}, ${nb}, 0.16)`;
          ctx.fill();
          ctx.strokeStyle = `rgba(${nr}, ${ng}, ${nb}, 0.78)`;
          ctx.lineWidth = 1.1;
          ctx.stroke();

          const tip = project(
            {
              x: tri.center.x + tri.n.x * 0.27,
              y: tri.center.y + tri.n.y * 0.27,
              z: tri.center.z + tri.n.z * 0.27,
            },
            fov,
            cx,
            cy,
          );
          ctx.beginPath();
          ctx.moveTo(tri.scenter.x, tri.scenter.y);
          ctx.lineTo(tip.x, tip.y);
          ctx.strokeStyle = "rgba(229, 163, 64, 0.9)";
          ctx.lineWidth = 1.2;
          ctx.stroke();
        } else {
          // Warm gunmetal PBR shading + Snell Fresnel rim
          let r = 20;
          let g = 23;
          let b = 31;
          const viewDir = normalize({ x: -tri.center.x, y: -tri.center.y, z: 4.6 - tri.center.z });

          for (const l of lights3d) {
            const toL = sub(l.pos, tri.center);
            const distSq = Math.max(0.8, toL.x * toL.x + toL.y * toL.y + toL.z * toL.z);
            const lDir = normalize(toL);
            const ndotl = Math.max(0, dot(tri.n, lDir));
            const halfV = normalize({
              x: lDir.x + viewDir.x,
              y: lDir.y + viewDir.y,
              z: lDir.z + viewDir.z,
            });
            const spec = Math.pow(Math.max(0, dot(tri.n, halfV)), 28);
            const atten = 2.65 / distSq;
            r += l.color[0] * (ndotl * 0.58 + spec * 1.18) * atten;
            g += l.color[1] * (ndotl * 0.58 + spec * 1.18) * atten;
            b += l.color[2] * (ndotl * 0.58 + spec * 1.18) * atten;
          }

          const fresnel = Math.pow(1 - Math.max(0, tri.facing), 2.5);
          r += fresnel * 195;
          g += fresnel * 145;
          b += fresnel * 75;

          const isWireHalf = curMode === "pbr" && tri.scenter.x > sweepX;
          if (isWireHalf) {
            ctx.fillStyle = `rgba(${Math.min(255, Math.round(r))}, ${Math.min(255, Math.round(g))}, ${Math.min(255, Math.round(b))}, 0.22)`;
            ctx.fill();
            ctx.strokeStyle = `rgba(229, 163, 64, ${0.42 + fresnel * 0.48})`;
            ctx.lineWidth = 1.05;
            ctx.stroke();
          } else {
            ctx.fillStyle = `rgba(${Math.min(255, Math.round(r))}, ${Math.min(255, Math.round(g))}, ${Math.min(255, Math.round(b))}, 0.9)`;
            ctx.fill();
            ctx.strokeStyle = `rgba(255, 255, 255, ${0.12 + fresnel * 0.28})`;
            ctx.lineWidth = 0.85;
            ctx.stroke();
          }
        }
      }

      // Split scanline showing AgX PBR vs Snell/Wireframe
      if (curMode === "pbr") {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(sweepX, 42);
        ctx.lineTo(sweepX, height - 18);
        ctx.strokeStyle = "rgba(229, 163, 64, 0.45)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        ctx.fillStyle = "rgba(243, 193, 112, 0.9)";
        ctx.fillText("AgX PBR", Math.max(12, sweepX - 56), height - 12);
        ctx.fillStyle = "rgba(147, 192, 255, 0.88)";
        ctx.fillText("SNELL + WIRE", Math.min(width - 84, sweepX + 8), height - 12);
        ctx.restore();
      }

      // Orbiting lights in front
      for (const l of lights3d) {
        if (l.pos.z < 0) continue;
        const glow = ctx.createRadialGradient(l.screen.x, l.screen.y, 1, l.screen.x, l.screen.y, 34);
        glow.addColorStop(0, "#ffffff");
        glow.addColorStop(0.24, `rgba(${l.color[0]},${l.color[1]},${l.color[2]},0.95)`);
        glow.addColorStop(1, `rgba(${l.color[0]},${l.color[1]},${l.color[2]},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(l.screen.x, l.screen.y, 34, 0, Math.PI * 2);
        ctx.fill();
      }

      // Bottom-left 3D orientation triad matching editor axes (X red, Y green, Z blue)
      const ox = 28;
      const oy = height - 28;
      const drawTriadAxis = (v: Vec3, color: string, label: string) => {
        const rv = rotXY(v, pitch * 0.45, yaw * 0.5);
        const ex = ox + rv.x * 18;
        const ey = oy - rv.y * 18;
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.lineTo(ex, ey);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '700 8.5px "JetBrains Mono", monospace';
        ctx.fillText(label, ex + 2, ey + 2);
      };
      drawTriadAxis({ x: 1, y: 0, z: 0 }, "#ee5d5d", "X");
      drawTriadAxis({ x: 0, y: 1, z: 0 }, "#54c973", "Y");
      drawTriadAxis({ x: 0, y: 0, z: 1 }, "#5c9ef8", "Z");

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  return (
    <div class="optics-stage">
      <div class="optics-topbar">
        <div class="optics-title">
          <span class="optics-live-dot" />
          <span>Scene</span>
          <span style="color: var(--text-dim);">· WebGPU Forward+</span>
        </div>
        <div class="optics-modes" role="tablist" aria-label="Viewport render mode">
          <button
            type="button"
            class={`optics-mode-btn${mode === "pbr" ? " active" : ""}`}
            onClick={() => setMode("pbr")}
          >
            PBR + Refract
          </button>
          <button
            type="button"
            class={`optics-mode-btn${mode === "wireframe" ? " active" : ""}`}
            onClick={() => setMode("wireframe")}
          >
            MRT Normals
          </button>
          <button
            type="button"
            class={`optics-mode-btn${mode === "clusters" ? " active" : ""}`}
            onClick={() => setMode("clusters")}
          >
            16×9 Clusters
          </button>
        </div>
      </div>

      <div class="optics-canvas-wrap">
        <canvas ref={canvasRef} class="optics-canvas" />
        <div class="optics-hud-tl">
          <span class="hud-chip">
            <strong>Persp</strong> · 60°
          </span>
        </div>
        <div class="optics-hud-tr">
          <span class="hud-chip tabular">
            <span class="optics-live-dot" />
            <strong>{fps}</strong> fps
          </span>
        </div>
      </div>

      <div class="optics-footer">
        <span>
          <strong>Target:</strong> rgba16float · Reverse-Z
        </span>
        <span class="tabular">
          <strong>Clusters:</strong> {mode === "clusters" ? activeClusters : 48} / 3,456
        </span>
        <span class="optics-hint">Drag to orbit · Hover to refract</span>
      </div>
    </div>
  );
}
