/**
 * Adaptive Cover Aura — extracts rich primary & secondary accent hues from a book cover.
 */

function rgbToHex(r, g, b) {
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function saturationScore(r, g, b) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const lum = (max + min) / 2;
  if (lum < 0.12 || lum > 0.88) return 0.1;
  const sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * lum - 1));
  return 0.25 + sat * 1.8;
}

export function applyAuraFromPalette(palette) {
  const p = palette?.primary || "#64d2ff";
  const s = palette?.secondary || "#a78bfa";
  document.documentElement.style.setProperty("--aura-primary", p);
  document.documentElement.style.setProperty("--aura-secondary", s);
}

export function extractAuraFromImageUrl(url, fallbackPalette) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 28;
        canvas.height = 28;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 28, 28);
        const data = ctx.getImageData(0, 0, 28, 28).data;

        let rSum = 0, gSum = 0, bSum = 0, wSum = 0;
        let r2Sum = 0, g2Sum = 0, b2Sum = 0, w2Sum = 0;

        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const w = saturationScore(r, g, b);
          if (i < data.length / 2) {
            rSum += r * w; gSum += g * w; bSum += b * w; wSum += w;
          } else {
            r2Sum += r * w; g2Sum += g * w; b2Sum += b * w; w2Sum += w;
          }
        }
        const primary = wSum > 0 ? rgbToHex(rSum / wSum, gSum / wSum, bSum / wSum) : (fallbackPalette?.primary || "#64d2ff");
        const secondary = w2Sum > 0 ? rgbToHex(r2Sum / w2Sum, g2Sum / w2Sum, b2Sum / w2Sum) : (fallbackPalette?.secondary || "#a78bfa");
        const pal = { primary, secondary };
        applyAuraFromPalette(pal);
        resolve(pal);
      } catch {
        applyAuraFromPalette(fallbackPalette);
        resolve(fallbackPalette || { primary: "#64d2ff", secondary: "#a78bfa" });
      }
    };
    img.onerror = () => {
      applyAuraFromPalette(fallbackPalette);
      resolve(fallbackPalette || { primary: "#64d2ff", secondary: "#a78bfa" });
    };
    img.src = url;
  });
}
