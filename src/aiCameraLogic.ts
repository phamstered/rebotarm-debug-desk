import { applyPoint, type Vec3 } from "./kinematicsLogic";
import { backProjectPixel, depthMetersFromBytes, isBigEndian, type ColoredPointCloud } from "./rgbdPointCloudLogic";

type Plane = NonNullable<ColoredPointCloud["depthPreview"]>;
export type Aim = { x: number; y: number };
export const centerAim = { x: 0.5, y: 0.5 };

// CSS object-fit: contain adds bars when the viewer and stream have different aspect ratios.
export function cameraAim(rect: DOMRect, width: number, height: number, clientX: number, clientY: number) {
  const scale = Math.min(rect.width / width, rect.height / height);
  const x = .5 + (clientX - rect.left - rect.width / 2) / (scale * width);
  const y = .5 + (clientY - rect.top - rect.height / 2) / (scale * height);
  return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : null;
}

function reader({ image, bytes }: Plane) {
  const big = isBigEndian(image.is_bigendian);
  const stride = image.encoding.toLowerCase() === "32fc1" ? 4 : 2;
  return (u: number, v: number) => depthMetersFromBytes(image.encoding, bytes, v * image.step + u * stride, big);
}

export function sampleWrist(plane: Plane, aim: Aim, tcp?: Vec3) {
  const u = Math.floor(aim.x * plane.image.width), v = Math.floor(aim.y * plane.image.height);
  const depth = reader(plane)(u, v);
  if (depth === null) return null;
  const [fx, , cx, , fy, cy] = plane.intrinsics;
  const optical = backProjectPixel(u + .5, v + .5, depth, fx, fy, cx, cy);
  const point = applyPoint(plane.opticalToTarget, optical);
  const offset = tcp && point.map((value, i) => (value - tcp[i]) * 1000);
  return { depthMm: depth * 1000, offset: offset?.every(Number.isFinite) ? offset : undefined };
}

// Rows of the optical-to-base rotation are base directions in the optical frame.
// Optical +X is right, +Y down, +Z away from the camera.
export function baseDirections(plane: Plane) {
  const m = plane.opticalToTarget;
  return [0, 4, 8].map(i => {
    const [x, y, z] = m.slice(i, i + 3);
    if (![x, y, z].every(Number.isFinite)) return "—";
    if (Math.abs(z) > .92) return z > 0 ? "远" : "近";
    return "→↘↓↙←↖↑↗"[(Math.round(Math.atan2(y, x) * 4 / Math.PI) + 8) % 8];
  });
}

// Fixed scale across frames. Invalid depth stays black instead of appearing very close.
export function wristDepthImage(plane: Plane) {
  const { width, height } = plane.image;
  const read = reader(plane);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let v = 0, i = 0; v < height; v++) {
    for (let u = 0; u < width; u++, i += 4) {
      const depth = read(u, v);
      if (depth !== null) {
        const t = Math.min(1, depth / 1.5);
        rgba[i] = 255 * (1 - 2 * t);
        rgba[i + 1] = 210 - 155 * Math.abs(2 * t - .7);
        rgba[i + 2] = 40 + 215 * t;
      }
      rgba[i + 3] = 255;
    }
  }
  return { width, height, rgba };
}
