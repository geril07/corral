import { useMemo } from "react";
import { encodeQrMatrix, type QrErrorCorrection } from "./qr-matrix.ts";

const QUIET_ZONE = 4;

/**
 * Inline SVG QR code with a 4-module quiet zone. Always renders dark modules on a white
 * background regardless of theme, because phone cameras require dark-on-light contrast.
 */
export function QrCode({
  value,
  label = "Pairing QR code",
  size = 200,
  errorCorrection = "M",
}: {
  value: string;
  label?: string;
  size?: number;
  errorCorrection?: QrErrorCorrection;
}) {
  const { viewBoxSize, pathData } = useMemo(() => {
    const matrix = encodeQrMatrix(value, { errorCorrection });
    const count = matrix.modules.length;
    const total = count + QUIET_ZONE * 2;
    const segments: string[] = [];
    for (let y = 0; y < count; y++) {
      const row = matrix.modules[y]!;
      for (let x = 0; x < count; x++) {
        if (row[x]) {
          segments.push(`M${x + QUIET_ZONE},${y + QUIET_ZONE}h1v1h-1z`);
        }
      }
    }
    return { viewBoxSize: total, pathData: segments.join("") };
  }, [value, errorCorrection]);

  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
      shapeRendering="crispEdges"
      className="block rounded-md border border-border"
    >
      <rect width={viewBoxSize} height={viewBoxSize} fill="#ffffff" />
      <path d={pathData} fill="#000000" />
    </svg>
  );
}
